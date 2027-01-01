import Database from 'better-sqlite3';
import { type AgentSqlDatabase, MobileAgentStorage } from '../../../services/AgentStorageService';
import { readConversationResources, saveConversationResource } from '../conversationResources';

jest.mock('ai', () => ({}), { virtual: true });
jest.mock('expo-sqlite', () => ({ openDatabaseAsync: jest.fn() }));
jest.mock('expo-file-system/legacy', () => ({}));
jest.mock('expo-sharing', () => ({}));
jest.mock('expo-file-system', () => ({ Directory: jest.fn(), File: jest.fn(), Paths: { document: {} } }));
jest.mock('expo-crypto', () => {
  let sequence = 0;
  return { randomUUID: () => `uuid-${++sequence}` };
});

function storageFor(database: Database.Database) {
  const sql: AgentSqlDatabase = {
    execAsync(source) {
      database.exec(source);
      return Promise.resolve();
    },
    getAllAsync<T>(source: string, parameters = []) {
      return Promise.resolve(database.prepare(source).all(...parameters) as T[]);
    },
    getFirstAsync<T>(source: string, parameters = []) {
      return Promise.resolve((database.prepare(source).get(...parameters) as T | undefined) ?? null);
    },
    runAsync(source, parameters = []) {
      return Promise.resolve({ changes: database.prepare(source).run(...parameters).changes });
    },
    async withTransactionAsync(task) {
      database.exec('BEGIN IMMEDIATE');
      try {
        await task();
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
  };
  return new MobileAgentStorage(() => Promise.resolve(sql));
}

describe('conversation resource metadata', () => {
  let database: Database.Database;
  let storage: MobileAgentStorage;
  const local = { type: 'wiki', nodeId: 'phone', workspaceId: 'notes', name: 'Notes' } as const;
  const remote = { ...local, nodeId: 'desktop', name: 'Work' };
  const folder = { type: 'folder', nodeId: 'desktop', path: 'C:\\项目' } as const;
  beforeEach(async () => {
    database = new Database(':memory:');
    storage = storageFor(database);
    await storage.appendLocalEvent({
      kind: 'metadataPatch',
      originNodeId: 'phone',
      conversationId: 'chat',
      eventId: 'created',
      timestamp: 1,
      patch: { title: 'Original', executionPeerId: 'desktop' },
    });
  });
  afterEach(() => {
    database.close();
  });

  it('persists device-qualified references and defaults together, including after reopening storage', async () => {
    const append = jest.spyOn(storage, 'appendLocalEvent');
    await saveConversationResource(storage, 'chat', 'phone', { action: 'attach', item: local });
    await saveConversationResource(storage, 'chat', 'phone', { action: 'attach', item: local });
    await saveConversationResource(storage, 'chat', 'phone', { action: 'default', item: remote });
    expect(append).toHaveBeenCalledTimes(2);
    expect(append.mock.calls[1][0]).toMatchObject({
      kind: 'metadataPatch',
      originNodeId: 'phone',
      patch: { wiki: { nodeId: 'desktop', workspaceId: 'notes' }, resources: [local, remote] },
    });
    await saveConversationResource(storage, 'chat', 'phone', { action: 'default', item: folder });
    const reopened = storageFor(database);
    expect(await reopened.getConversationMeta('chat')).toMatchObject({
      title: 'Original',
      executionPeerId: 'desktop',
      folder: { nodeId: 'desktop', path: folder.path },
      wiki: { nodeId: 'desktop', workspaceId: 'notes' },
      resources: [local, remote, folder],
    });
    await saveConversationResource(reopened, 'chat', 'phone', { action: 'clear', item: remote });
    await saveConversationResource(reopened, 'chat', 'phone', { action: 'remove', item: folder });
    expect(await readConversationResources(storage, 'chat')).toEqual({
      wiki: null,
      folder: { nodeId: 'desktop', path: folder.path },
      resources: [local, remote],
    });
  });

  it('preserves concurrent additions, rejects stale clears and persists an empty list', async () => {
    await saveConversationResource(storage, 'chat', 'phone', { action: 'default', item: local });
    await storage.appendLocalEvent({
      kind: 'metadataPatch',
      originNodeId: 'desktop',
      conversationId: 'chat',
      eventId: 'changed',
      timestamp: 2,
      patch: { wiki: { nodeId: 'desktop', workspaceId: 'notes' }, resources: [local, remote] },
    });
    await expect(saveConversationResource(storage, 'chat', 'phone', { action: 'clear', item: local })).rejects.toThrow('conversation_default_changed');
    await saveConversationResource(storage, 'chat', 'phone', { action: 'remove', item: local });
    expect((await readConversationResources(storage, 'chat')).resources).toEqual([remote]);
    await saveConversationResource(storage, 'chat', 'phone', { action: 'remove', item: remote });
    expect((await storageFor(database).getConversationMeta('chat'))?.resources).toEqual([]);
    await expect(saveConversationResource(storage, 'missing', 'phone', { action: 'attach', item: local })).rejects.toThrow('conversation_unavailable');
  });
});
