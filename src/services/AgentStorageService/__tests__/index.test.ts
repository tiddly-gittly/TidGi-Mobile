// Storage conformance comes from MemeLoop's explicit testing entrypoint; the
// optional AI SDK runtime remains outside this native persistence suite.
jest.mock('ai', () => ({}), { virtual: true });
jest.mock('expo-sqlite', () => ({ openDatabaseAsync: jest.fn() }));
jest.mock('expo-file-system/legacy', () => ({ copyAsync: jest.fn() }));
jest.mock('expo-sharing', () => ({ shareAsync: jest.fn() }));
jest.mock('expo-file-system', () => ({
  Directory: jest.fn(),
  File: jest.fn(),
  Paths: { document: {} },
}));
jest.mock('expo-crypto', () => {
  let sequence = 0;
  return { randomUUID: () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}` };
});

import Database from 'better-sqlite3';
import { openDatabaseAsync } from 'expo-sqlite';
import {
  type AgentConversationUpdate,
  type AgentRunRecord,
  assertAtomicAgentRetryStoreConformance,
  type ChatMessage,
  type ConversationEvent,
  type ConversationMessageCursor,
} from 'memeloop';
import { ARTIFACT_STREAM_PROTOCOL, ChatSyncEngine, type ChatSyncPeer, mainConversationSyncStorage } from 'memeloop/device-network/portable';
import { AGENT_DEVICE_RPC_METHODS, assertAgentDeviceRpcRequest, createAgentDeviceRpcClient, type Device, readConversationAttachmentChunk } from 'memeloop/mobile';
import { runStorageConformance } from 'memeloop/testing';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mobileAttachmentRecovery } from '../../../pages/AgentChat/attachmentAccess';
import { MobileConversationDirectoryController } from '../../../pages/AgentChat/conversationDirectory';
import { type AgentSqlDatabase, MOBILE_AGENT_DATABASE_NAME, MobileAgentStorage } from '..';
import type { MobileAttachmentFileStore } from '../attachmentFileStore';

function createTestDatabase(
  onRun?: (source: string) => void,
  onQuery?: (source: string) => void,
  onCreate?: (database: Database.Database) => void,
  filename = ':memory:',
): AgentSqlDatabase {
  const database = new Database(filename);
  onCreate?.(database);
  return {
    execAsync(source) {
      database.exec(source);
      return Promise.resolve();
    },
    getAllAsync<T>(source: string, parameters = []) {
      onQuery?.(source);
      return Promise.resolve(Array.from(database.prepare(source).all(...parameters)) as T[]);
    },
    getFirstAsync<T>(source: string, parameters = []) {
      onQuery?.(source);
      return Promise.resolve((database.prepare(source).get(...parameters) as T | undefined) ?? null);
    },
    runAsync(source, parameters = []) {
      onRun?.(source);
      const result = database.prepare(source).run(...parameters);
      return Promise.resolve({ changes: result.changes });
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
}

function message(messageId: string, lamportClock: number, content = messageId): ChatMessage {
  return {
    messageId,
    turnId: messageId,
    conversationId: 'conversation-1',
    originNodeId: 'phone',
    originSequence: lamportClock,
    timestamp: lamportClock,
    lamportClock,
    role: lamportClock === 1 ? 'user' : 'assistant',
    parts: [{ type: 'text', text: content }],
    content,
  };
}

class InMemoryAttachmentFiles implements MobileAttachmentFileStore {
  public readonly files = new Map<string, Uint8Array>();
  public maximumRead = 0;
  public maximumWrite = 0;
  public writes = 0;

  public exists(uri: string): boolean {
    return this.files.has(uri);
  }

  public clear(): Promise<void> {
    this.files.clear();
    return Promise.resolve();
  }

  public createTemporary(uploadId: string): Promise<string> {
    const uri = `memory://staging/${uploadId}`;
    if (this.files.has(uri)) return Promise.reject(new Error('staging exists'));
    this.files.set(uri, new Uint8Array());
    return Promise.resolve(uri);
  }

  public delete(uri: string): Promise<void> {
    this.files.delete(uri);
    return Promise.resolve();
  }

  public publish(temporaryUri: string, contentHash: string, expectedSize: number): Promise<string> {
    const bytes = this.files.get(temporaryUri);
    if (!bytes || bytes.byteLength !== expectedSize) return Promise.reject(new Error('size mismatch'));
    const uri = `memory://objects/${contentHash.slice('sha256:'.length)}`;
    this.files.set(uri, bytes);
    this.files.delete(temporaryUri);
    return Promise.resolve(uri);
  }

  public isPublishedObject(uri: string, contentHash: string): boolean {
    return uri === `memory://objects/${contentHash.slice('sha256:'.length)}`;
  }

  public isTemporary(uri: string, uploadId: string): boolean {
    return uri === `memory://staging/${uploadId}`;
  }

  public read(uri: string, offset: number, maxBytes: number): Promise<Uint8Array> {
    const bytes = this.files.get(uri);
    if (!bytes) return Promise.reject(new Error('missing'));
    this.maximumRead = Math.max(this.maximumRead, maxBytes);
    return Promise.resolve(bytes.slice(offset, offset + maxBytes));
  }

  public size(uri: string): Promise<number> {
    const bytes = this.files.get(uri);
    return bytes ? Promise.resolve(bytes.byteLength) : Promise.reject(new Error('missing'));
  }

  public write(uri: string, offset: number, bytes: Uint8Array): Promise<void> {
    const current = this.files.get(uri);
    if (!current || current.byteLength !== offset) return Promise.reject(new Error('offset mismatch'));
    this.maximumWrite = Math.max(this.maximumWrite, bytes.byteLength);
    this.writes += 1;
    const next = new Uint8Array(offset + bytes.byteLength);
    next.set(current);
    next.set(bytes, offset);
    this.files.set(uri, next);
    return Promise.resolve();
  }
}

async function readAllMessagesForTest(current: MobileAgentStorage, conversationId = 'conversation-1'): Promise<ChatMessage[]> {
  const items: ChatMessage[] = [];
  let after: ConversationMessageCursor | undefined;
  let expectedRevision: string | undefined;
  for (;;) {
    const page = await current.getFullContentMessagePage(conversationId, {
      ...(after ? { after } : {}),
      ...(expectedRevision ? { expectedRevision } : {}),
      direction: 'forward',
      limit: 50,
      maxBytes: 256 * 1024,
    });
    if (page.reset) throw new Error('unexpected message-page reset');
    items.push(...page.items);
    if (!page.hasMoreAfter || !page.endCursor) return items;
    after = page.endCursor;
    expectedRevision = page.revision;
  }
}

describe('MobileAgentStorage', () => {
  it('publishes committed multi-conversation directory changes for existing and later sync events', async () => {
    const current = new MobileAgentStorage(() => Promise.resolve(createTestDatabase()));
    const changed = jest.fn();
    const unsubscribe = current.observeConversationDirectory(changed);
    const existing = ['main', 'project-a', 'project-b'].map((conversationId, index) => ({
      ...message(`import-${index}`, 1),
      conversationId,
      originNodeId: 'isolated-desktop',
    }));
    await current.insertMessagesIfAbsent(existing);
    expect(changed).toHaveBeenCalledTimes(1);
    const directory = await current.listConversationsPage({ limit: 20, maxBytes: 256 * 1024 });
    expect(directory.reset).toBe(false);
    if (directory.reset) throw new Error('unexpected reset');
    expect(directory.items.map(item => item.conversationId).sort()).toEqual(['main', 'project-a', 'project-b']);
    await expect(current.listConversationsPage({
      query: { conversationIds: ['project-b'], isUserInitiated: true },
      limit: 20,
      maxBytes: 256 * 1024,
    })).resolves.toMatchObject({ total: 1, items: [{ conversationId: 'project-b' }] });
    await current.insertMessagesIfAbsent(existing);
    expect(changed).toHaveBeenCalledTimes(1);
    await current.insertMessagesIfAbsent([{ ...message('future-import', 1), conversationId: 'future', originNodeId: 'isolated-desktop' }]);
    expect(changed).toHaveBeenCalledTimes(2);
    unsubscribe();
    await current.insertMessagesIfAbsent([{ ...message('after-unsubscribe', 1), conversationId: 'later' }]);
    expect(changed).toHaveBeenCalledTimes(2);
  });

  let database: AgentSqlDatabase;

  beforeEach(async () => {
    // This SQLite adapter resolves synchronously. Give native callbacks (including WebCrypto)
    // and timers an event-loop turn between tests, just as the Expo driver does on I/O.
    await new Promise<void>(resolve => setImmediate(resolve));
    jest.clearAllMocks();
    database = createTestDatabase();
  });

  const storage = () => new MobileAgentStorage(() => Promise.resolve(database));

  it('enforces stored conversation-update denial despite a user reset and explicit local selection', async () => {
    const current = storage();
    const definition = { id: 'restricted', name: 'Restricted', description: '', toolPolicy: { disabledTools: ['conversation-update'] } };
    await current.appendLocalEvent({
      conversationId: 'restricted-chat',
      originNodeId: 'phone',
      eventId: 'init',
      timestamp: 1,
      kind: 'metadataPatch',
      patch: {
        definitionId: definition.id,
        executionPeerId: 'phone',
        disabledTools: [],
        instanceDelta: { toolPolicy: { allowedTools: ['conversation-update'], disabledTools: [] } },
      },
    });
    await database.runAsync('INSERT INTO definitions (id, definitionJson) VALUES (?, ?)', [definition.id, JSON.stringify(definition)]);
    expect(await current.getAgentDefinition(definition.id)).toStrictEqual(definition);
    expect(await current.listAgentDefinitions()).toStrictEqual([definition]);
    await expect(current.updateConversationFromTool('restricted-chat', 'phone', { shortName: 'Blocked', resources: [] })).rejects.toThrow('conversation-update is disabled');
    const meta = await current.getConversationMeta('restricted-chat');
    expect(meta).not.toHaveProperty('shortName');
    expect(meta).not.toHaveProperty('resources');
  });

  it('refuses incompatible SQLite definitions instead of translating them during lookup or enumeration', async () => {
    const current = storage();
    await current.listAgentDefinitions();
    const invalid = { id: 'invalid', name: 'Invalid', description: '', unsupported: 'incompatible' };
    await database.runAsync('INSERT INTO definitions (id, definitionJson) VALUES (?, ?)', [invalid.id, JSON.stringify(invalid)]);
    await expect(current.getAgentDefinition(invalid.id)).rejects.toThrow('unsupported_agent_format');
    await expect(current.listAgentDefinitions()).rejects.toThrow('unsupported_agent_format');
  });

  it.each([
    { prompts: [{ id: 'custom' }], promptTrees: { summary: [{ id: 'detail' }] } },
    { prompts: [] },
    { promptTrees: { summary: [] } },
  ])('requires confirmation to replace edited Persona trees %j without resetting host inputs or policy', async contributions => {
    const current = storage();
    const preserved = {
      modelConfig: { providerId: 'account', modelId: 'model' },
      toolPolicy: { disabledTools: ['search'], options: { lookup: { limit: 10 } } },
      workflowInputs: { workspace: 'local' },
    };
    const previous = { ...preserved, contributions };
    await current.appendLocalEvent({
      conversationId: 'custom',
      originNodeId: 'phone',
      eventId: 'init',
      timestamp: 1,
      kind: 'metadataPatch',
      patch: { definitionId: 'old', executionPeerId: 'phone', instanceDelta: previous },
    });
    await expect(current.switchConversationWorkflow('custom', 'phone', 'old', 'new')).rejects.toThrow('confirmation_required');
    await expect(current.switchConversationWorkflow('custom', 'phone', 'old', 'new', {})).rejects.toThrow('prompt_source_changed');
    // Confirmation can come back in a different object key order than the event.
    await current.switchConversationWorkflow('custom', 'phone', 'old', 'new', { contributions, ...preserved });
    const next = await current.getConversationMeta('custom');
    expect(next?.instanceDelta).toEqual(preserved);
  });

  it('switches workflow on an idle local conversation only, preserving history and rejecting stale bindings', async () => {
    const current = storage();
    const source = message('original', 1);
    const { conversationId } = source;
    await current.insertMessagesIfAbsent([source]);
    await current.appendLocalEvent({
      conversationId,
      kind: 'metadataPatch',
      eventId: 'initial',
      timestamp: 2,
      originNodeId: 'phone',
      patch: { definitionId: 'one', executionPeerId: 'phone', title: 'Keep me' },
    });
    await expect(current.switchConversationWorkflow(conversationId, 'other', 'one', 'two')).rejects.toThrow('changed_or_busy');
    await current.switchConversationWorkflow(conversationId, 'phone', 'one', 'two');
    await expect(current.switchConversationWorkflow(conversationId, 'phone', 'one', 'three')).rejects.toThrow('changed_or_busy');
    await current.createOrGet({
      runId: 'workflow-run',
      conversationId,
      definitionId: 'two',
      turnId: 'turn-1',
      requestPeerId: 'phone',
      requestId: 'request-1',
      payloadDigest: 'a'.repeat(64),
      state: 'accepted',
      acceptedAt: 3,
      updatedAt: 3,
    });
    await expect(current.switchConversationWorkflow(conversationId, 'phone', 'two', 'three')).rejects.toThrow('changed_or_busy');
    expect(await storage().getConversationMeta(conversationId)).toMatchObject({ definitionId: 'two', title: 'Keep me', executionPeerId: 'phone' });
    expect(await current.getMessageById(conversationId, 'original')).toMatchObject({ content: 'original' });
  });

  it('preserves the trash state on reopen and removes text even when old pages arrive again', async () => {
    const current = storage();
    const source = message('original', 1, 'private content');
    const { conversationId } = source;
    await current.insertMessagesIfAbsent([source]);
    const change = (state: 'trash' | 'active' | 'purged', at: number): ConversationEvent => ({
      kind: 'metadataPatch',
      eventId: `edit:${at}`,
      conversationId,
      originSequence: at,
      lamportClock: at,
      timestamp: at,
      originNodeId: 'desktop',
      patch: { lifecycle: { state, at } },
    });
    await current.insertEventsIfAbsent([change('trash', 2)]);
    const reopened = storage();
    const list = (scope: 'active' | 'trash' | 'sync') => reopened.listConversationsPage({ query: { scope }, limit: 10, maxBytes: 65536 });
    await expect(list('active')).resolves.toMatchObject({ items: [] });
    await expect(list('trash')).resolves.toMatchObject({ items: [{ lastMessagePreview: 'private content' }] });
    await reopened.insertEventsIfAbsent([change('active', 4), change('trash', 3)]);
    await expect(list('active')).resolves.toMatchObject({ total: 1 });
    await reopened.insertEventsIfAbsent([change('trash', 5), change('purged', 6)]);
    await reopened.insertEventsIfAbsent([change('active', 4), change('active', 10)]);
    await expect(list('trash')).resolves.toMatchObject({ items: [] });
    await expect(list('sync')).resolves.toMatchObject({ items: [{ lifecycle: { state: 'purged' }, messageCount: 0 }] });
    expect(await database.getAllAsync('SELECT eventId FROM conversation_events WHERE kind <> ?', ['omitted'])).toEqual([{ eventId: 'edit:6' }]);
    expect(await database.getAllAsync('SELECT messageId FROM messages')).toEqual([]);
  });

  it('reads one indexed tool result and parameters with bounded Unicode pages', async () => {
    const current = storage();
    const content = '漢🙂'.repeat(16000);
    const source: ChatMessage = {
      ...message('detail', 1, content),
      role: 'tool',
      parts: [{ type: 'tool-result', toolName: 'inspect', toolCallId: 'selected', parameters: { query: 'selected 漢🙂'.repeat(9000) }, result: content }],
    };
    await current.insertMessagesIfAbsent([source]);
    const { conversationId, messageId, turnId, originNodeId, originSequence, timestamp, lamportClock } = source;
    const request = { identity: { conversationId, messageId, turnId, originNodeId, originSequence, timestamp, lamportClock }, maxBytes: 32768, toolResult: true };
    const first = await current.readMessageDetailPage(request);
    expect(first?.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(32768);
    const input = await current.readMessageDetailPage({ ...request, toolResult: false, toolInput: { name: 'inspect', callId: 'selected', index: 0 } });
    expect(input?.text).toContain('query: selected 漢🙂');
    let text = first!.text;
    let cursor = first!.nextCursor;
    while (cursor) {
      const page = await current.readMessageDetailPage({ ...request, cursor });
      text += page!.text;
      cursor = page!.nextCursor;
    }
    expect(text).toBe(content);
    expect(await current.readMessageDetailPage({ ...request, identity: { ...request.identity, conversationId: 'other' } })).toBeNull();
    const small: ChatMessage = {
      ...message('small', 2, 'ok'),
      role: 'tool',
      parts: [{ type: 'tool-result', toolName: 'inspect', toolCallId: 'small-call', parameters: { command: 'echo 🙂', nested: { enabled: true } }, result: 'ok' }],
    };
    await current.insertMessagesIfAbsent([small, { ...message('hidden', 3, content), hidden: true }]);
    expect(await database.getAllAsync('SELECT messageId FROM message_display_details ORDER BY messageId')).toEqual([{ messageId: 'detail' }]);
    const smallIdentity = {
      conversationId: small.conversationId,
      messageId: small.messageId,
      turnId: small.turnId,
      originNodeId: small.originNodeId,
      originSequence: small.originSequence,
      timestamp: small.timestamp,
      lamportClock: small.lamportClock,
    };
    expect((await current.readMessageDetailPage({ identity: smallIdentity, maxBytes: 32768, toolInput: { name: 'inspect', callId: 'small-call', index: 0 } }))?.text).toBe(
      'command: echo 🙂\nnested:\n  enabled: true',
    );
    await database.runAsync('DELETE FROM message_display_details WHERE messageId = ?', [messageId]);
    expect((await current.readMessageDetailPage(request))?.text).toBe(first!.text);
  });

  it('serializes concurrent chat snapshots and writes on the same native connection', async () => {
    const current = storage();
    await current.insertMessagesIfAbsent([message('user', 1, 'Initial prompt')]);
    const initial = await current.getMessagePage('conversation-1', { limit: 50, maxBytes: 256 * 1024 });
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const transaction = database.withTransactionAsync.bind(database);
    let pauseFirst = true;
    database.withTransactionAsync = task =>
      transaction(async () => {
        if (pauseFirst) {
          pauseFirst = false;
          entered.resolve(undefined);
          await release.promise;
        }
        await task();
      });
    const directory = current.listConversationsPage({ limit: 20, maxBytes: 256 * 1024 });
    await entered.promise;
    const reads = Promise.all([
      directory,
      current.getMessagePage('conversation-1', { limit: 50, maxBytes: 256 * 1024 }),
      current.getFullContentMessagePage('conversation-1', { limit: 50, maxBytes: 256 * 1024 }),
      current.getMessageWindowAround('conversation-1', {
        expectedRevision: initial.revision,
        focus: { kind: 'message', messageId: 'user', turnId: 'user' },
        maxMessages: 50,
        maxBytes: 256 * 1024,
      }),
      current.getConversationTimelinePage('conversation-1', { limit: 50, maxBytes: 128 * 1024 }),
      current.getTurnDetail({ conversationId: 'conversation-1', turnId: 'user' }),
      current.getConversationBranches('conversation-1', ['user']),
    ]);
    const write = current.insertMessagesIfAbsent([message('assistant', 2, 'Durable response')]);
    release.resolve(undefined);
    const snapshots = await reads;
    await write;
    for (const index of [0, 1, 2, 4, 5]) expect(snapshots[index]).not.toMatchObject({ reset: true });
    const window = snapshots[3];
    if (window.reset) {
      const latest = await current.getMessagePage('conversation-1', { limit: 50, maxBytes: 256 * 1024 });
      expect(window.revision).toBe(latest.revision);
      expect(window.revision).not.toBe(initial.revision);
    } else {
      expect(window.items[0].messageId).toBe('user');
      expect(window.revision).toBe(initial.revision);
    }
    expect((await readAllMessagesForTest(current)).map(item => item.content)).toEqual(['Initial prompt', 'Durable response']);

    jest.spyOn(database, 'getFirstAsync').mockRejectedValueOnce(new Error('read failed'));
    await expect(current.getMessagePage('conversation-1', { limit: 50, maxBytes: 256 * 1024 })).rejects.toThrow('read failed');
    await current.insertMessagesIfAbsent([message('later', 3)]);
    expect((await readAllMessagesForTest(current)).at(-1)?.messageId).toBe('later');
  });

  it('opens only the fresh MemeLoop v3 database name', async () => {
    jest.mocked(openDatabaseAsync).mockResolvedValueOnce(database as never);
    const current = new MobileAgentStorage();

    await current.listConversationsPage({ limit: 1, maxBytes: 1024 });

    expect(MOBILE_AGENT_DATABASE_NAME).toBe('meme-loop-v3.db');
    expect(openDatabaseAsync).toHaveBeenCalledTimes(1);
    expect(openDatabaseAsync).toHaveBeenCalledWith('meme-loop-v3.db');
  });

  it('persists conversation metadata and messages across storage instances', async () => {
    const first = storage();
    await first.insertMessagesIfAbsent([message('assistant', 2), message('user', 1, 'Plan a game')]);

    const second = storage();
    await expect(readAllMessagesForTest(second)).resolves.toEqual([
      message('user', 1, 'Plan a game'),
      message('assistant', 2),
    ]);
    await expect(second.listConversationsPage({ limit: 20, maxBytes: 256 * 1024 })).resolves.toMatchObject({
      reset: false,
      items: [expect.objectContaining({ conversationId: 'conversation-1', messageCount: 2, originClock: 2, title: 'Mobile conversation' })],
    });
  });

  it('does not turn private user text into a title on tail insert or projection rebuild', async () => {
    const current = storage();
    await current.insertMessagesIfAbsent([message('user', 1, 'Private first line')]);
    const meta = await current.getConversationMeta('conversation-1');
    expect(meta).toMatchObject({ title: 'Mobile conversation', lastMessagePreview: 'Private first line' });
    await current.upsertConversationMetadata({ ...meta!, title: '' });
    expect((await current.getConversationMeta('conversation-1'))?.title).toBe('');
    await current.upsertConversationMetadata({ ...meta!, title: 'Manual' });
    await current.insertMessagesIfAbsent([message('assistant', 2)]);
    expect((await current.getConversationMeta('conversation-1'))?.title).toBe('Manual');
  });

  it('keeps resident and timeline projections valid at UTF-16 surrogate boundaries', async () => {
    const current = storage();
    const timelineBoundary = `${'x'.repeat(238)}😀tail`;
    const displayBoundary = `${'y'.repeat(32_767)}😀${'z'.repeat(40_000)}`;
    await current.insertMessagesIfAbsent([
      { ...message('unicode-turn', 1, timelineBoundary), messageId: 'unicode-turn', turnId: 'unicode-turn', role: 'user' },
      {
        ...message('unicode-answer', 2, displayBoundary),
        reasoning_content: displayBoundary,
        turnId: 'unicode-turn',
      },
    ]);

    const messages = await current.getMessagePage('conversation-1', { limit: 2, maxBytes: 256 * 1024 });
    if (messages.reset) throw new Error('unexpected Unicode message-page reset');
    const projected = messages.items.find(item => item.messageId === 'unicode-answer');
    expect(projected?.content.endsWith('\uD83D')).toBe(false);
    expect(projected?.reasoning).toMatchObject({ text: '', hasMore: true });

    const timeline = await current.getConversationTimelinePage('conversation-1', {
      aroundEntryIndex: 0,
      limit: 2,
      maxBytes: 128 * 1024,
      previewLength: 240,
    });
    if (timeline.reset) throw new Error('unexpected Unicode timeline reset');
    const userEntry = timeline.items.find(entry => entry.kind === 'message' && entry.role === 'user');
    if (!userEntry || userEntry.kind !== 'message') throw new Error('missing Unicode user timeline entry');
    expect(userEntry.preview).toBe(`${'x'.repeat(238)}…`);
    expect(userEntry.preview.endsWith('\uD83D')).toBe(false);
  });

  it('projects each multi-agent message with bounded actor metadata', async () => {
    const current = storage();
    const user = { ...message('participant-turn', 1, 'coordinate agents'), messageId: 'participant-turn', turnId: 'participant-turn', role: 'user' as const };
    const responses: ChatMessage[] = Array.from({ length: 6 }, (_, index) => ({
      ...message(`participant-${index}`, index + 2, `${'😀'.repeat(90)} response ${index}`),
      metadata: { actorId: `actor-${index}`, actorLabel: `Agent ${index}` },
      originNodeId: `node-${index}`,
      originSequence: 1,
      role: index % 2 === 0 ? 'assistant' as const : 'agent' as const,
      turnId: 'participant-turn',
    }));
    await current.insertMessagesIfAbsent([user, ...responses]);

    const timeline = await current.getConversationTimelinePage('conversation-1', {
      aroundEntryIndex: 0,
      limit: 7,
      maxBytes: 128 * 1024,
      previewLength: 160,
    });
    if (timeline.reset) throw new Error('unexpected participant timeline reset');
    const responsesInTimeline = timeline.items.filter(entry => entry.kind === 'message' && entry.role !== 'user');
    expect(responsesInTimeline.map(entry => entry.kind === 'message' ? entry.actorId : '')).toEqual([
      'actor-0',
      'actor-1',
      'actor-2',
      'actor-3',
      'actor-4',
      'actor-5',
    ]);
    expect(timeline.items.every(item => Buffer.byteLength(JSON.stringify(item), 'utf8') <= 2 * 1024)).toBe(true);
    expect(responsesInTimeline.every(entry => entry.kind === 'message' && !entry.preview.endsWith('\uD83D'))).toBe(true);
  });

  it('serves Core turn-detail projections with scoped keyset cursors', async () => {
    const current = storage();
    await current.insertMessagesIfAbsent([
      { ...message('turn-1', 1, 'question'), turnId: 'turn-1' },
      { ...message('turn-answer-1', 2, 'first answer'), turnId: 'turn-1' },
      { ...message('turn-answer-2', 3, 'second answer'), turnId: 'turn-1' },
      { ...message('other-turn', 4, 'unrelated'), turnId: 'turn-2' },
    ]);

    const recent = await current.getTurnDetail({
      conversationId: 'conversation-1',
      turnId: 'turn-1',
      direction: 'backward',
      limit: 2,
      maxBytes: 64 * 1024,
    });
    expect(recent.items.map(item => item.messageId)).toEqual(['turn-answer-1', 'turn-answer-2']);
    expect(recent).toMatchObject({ turnId: 'turn-1', hasMoreBefore: true, hasMoreAfter: false });
    expect(recent.previousCursor).toEqual(expect.any(String));
    expect(recent).not.toHaveProperty('nextCursor');

    const older = await current.getTurnDetail({
      conversationId: 'conversation-1',
      turnId: 'turn-1',
      cursor: recent.previousCursor,
      seenCursor: recent.previousCursor,
      direction: 'backward',
      limit: 2,
      maxBytes: 64 * 1024,
    });
    expect(older.items.map(item => item.messageId)).toEqual(['turn-1']);
    expect(older).toMatchObject({
      turnId: 'turn-1',
      hasMoreBefore: false,
      hasMoreAfter: true,
      seenCursorFound: true,
    });
    expect(older.nextCursor).toEqual(expect.any(String));
    expect(older).not.toHaveProperty('previousCursor');

    await expect(current.getTurnDetail({
      conversationId: 'conversation-1',
      turnId: 'turn-2',
      cursor: recent.previousCursor,
      limit: 2,
      maxBytes: 64 * 1024,
    })).rejects.toThrow('conversation_projection_cursor_stale');
  });

  it('persists attachment bytes used by cross-device sync', async () => {
    const first = storage();
    const reference = { contentHash: 'hash', filename: 'note.txt', mimeType: 'text/plain', size: 3 };
    await first.saveAttachment(reference, new Uint8Array([1, 2, 3]));

    const reloaded = storage();
    await expect(reloaded.getAttachment('hash')).resolves.toEqual(reference);
    await expect(reloaded.readAttachmentData('hash')).resolves.toEqual(new Uint8Array([1, 2, 3]));
  });

  it('streams attachment uploads through bounded files with durable idempotency and range reads', async () => {
    const files = new InMemoryAttachmentFiles();
    let id = 0;
    const current = new MobileAgentStorage(
      () => Promise.resolve(database),
      namespace => `${namespace}:${++id}`,
      files,
    );
    const totalBytes = 700 * 1024;
    const bytes = Uint8Array.from({ length: totalBytes }, (_, index) => index % 251);
    const contentHash = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const context = { ownerPeerId: 'phone' };
    const beginRequest = {
      conversationId: 'conversation-upload',
      filename: 'large.bin',
      mimeType: 'application/octet-stream',
      requestId: 'begin-1',
      totalBytes,
    };
    const begin = await current.beginAttachmentUpload(beginRequest, context);
    await expect(current.beginAttachmentUpload(beginRequest, context)).resolves.toEqual(begin);
    expect(begin.maxChunkBytes).toBe(512 * 1024);

    const first = bytes.slice(0, begin.maxChunkBytes);
    const firstRequest = {
      byteLength: first.byteLength,
      conversationId: begin.conversationId,
      data: first,
      offset: 0,
      requestId: 'chunk-1',
      uploadId: begin.uploadId,
    };
    const firstResponse = await current.writeAttachmentUploadChunk(firstRequest, context);
    await expect(current.writeAttachmentUploadChunk(firstRequest, context)).resolves.toEqual(firstResponse);
    expect(files.writes).toBe(1);
    const second = bytes.slice(first.byteLength);
    await current.writeAttachmentUploadChunk({
      byteLength: second.byteLength,
      conversationId: begin.conversationId,
      data: second,
      offset: first.byteLength,
      requestId: 'chunk-2',
      uploadId: begin.uploadId,
    }, context);

    const commitRequest = {
      conversationId: begin.conversationId,
      requestId: 'commit-1',
      sha256: contentHash,
      size: totalBytes,
      uploadId: begin.uploadId,
    };
    const committed = await current.commitAttachmentUpload(commitRequest, context);
    await expect(current.commitAttachmentUpload(commitRequest, context)).resolves.toEqual(committed);
    await expect(current.getAttachment(contentHash)).resolves.toEqual(committed.attachment);
    await expect(current.readAttachmentRange(contentHash, 511 * 1024, 4 * 1024)).resolves.toEqual(
      bytes.slice(511 * 1024, 515 * 1024),
    );
    await expect(current.readAttachmentData(contentHash)).rejects.toThrow('mobile_attachment_full_read_exceeds_memory_budget');
    expect(files.maximumRead).toBeLessThanOrEqual(512 * 1024);
    expect(files.maximumWrite).toBeLessThanOrEqual(512 * 1024);
  });

  it('rejects attachment offset and idempotency drift and removes explicitly aborted staging', async () => {
    const files = new InMemoryAttachmentFiles();
    const current = new MobileAgentStorage(
      () => Promise.resolve(database),
      namespace => `${namespace}:test`,
      files,
    );
    const context = { ownerPeerId: 'phone' };
    const begin = await current.beginAttachmentUpload({
      conversationId: 'conversation-upload',
      filename: 'note.bin',
      mimeType: 'application/octet-stream',
      requestId: 'begin-abort',
      totalBytes: 4,
    }, context);
    await current.writeAttachmentUploadChunk({
      byteLength: 2,
      conversationId: begin.conversationId,
      data: new Uint8Array([1, 2]),
      offset: 0,
      requestId: 'chunk-stable',
      uploadId: begin.uploadId,
    }, context);
    await expect(current.writeAttachmentUploadChunk({
      byteLength: 2,
      conversationId: begin.conversationId,
      data: new Uint8Array([9, 9]),
      offset: 0,
      requestId: 'chunk-stable',
      uploadId: begin.uploadId,
    }, context)).rejects.toMatchObject({ code: 'attachment_upload_conflict' });
    await expect(current.writeAttachmentUploadChunk({
      byteLength: 1,
      conversationId: begin.conversationId,
      data: new Uint8Array([3]),
      offset: 3,
      requestId: 'chunk-gap',
      uploadId: begin.uploadId,
    }, context)).rejects.toMatchObject({ code: 'attachment_upload_conflict' });

    await current.abortAttachmentUpload(begin.uploadId, begin.conversationId, context.ownerPeerId);
    expect([...files.files.keys()].filter(uri => uri.includes('staging'))).toEqual([]);
    await expect(current.commitAttachmentUpload({
      conversationId: begin.conversationId,
      requestId: 'commit-after-abort',
      sha256: `sha256:${'0'.repeat(64)}`,
      size: 4,
      uploadId: begin.uploadId,
    }, context)).rejects.toThrow('mobile_attachment_upload_not_found');
  });

  it('accepts the exact 64 MiB declaration and rejects max plus one before file creation', async () => {
    const files = new InMemoryAttachmentFiles();
    let id = 0;
    const current = new MobileAgentStorage(
      () => Promise.resolve(database),
      namespace => `${namespace}:${++id}`,
      files,
    );
    const context = { ownerPeerId: 'phone' };
    const maximum = 64 * 1024 * 1024;
    const accepted = await current.beginAttachmentUpload({
      conversationId: 'conversation-upload',
      filename: 'maximum.bin',
      mimeType: 'application/octet-stream',
      requestId: 'begin-maximum',
      totalBytes: maximum,
    }, context);
    await current.abortAttachmentUpload(accepted.uploadId, accepted.conversationId, context.ownerPeerId);

    await expect(current.beginAttachmentUpload({
      conversationId: 'conversation-upload',
      filename: 'too-large.bin',
      mimeType: 'application/octet-stream',
      requestId: 'begin-too-large',
      totalBytes: maximum + 1,
    }, context)).rejects.toThrow('mobile_attachment_invalid_begin');
    expect(files.files.size).toBe(0);
  });

  it('stages synchronized attachment chunks contiguously and publishes only after streaming verification', async () => {
    const files = new InMemoryAttachmentFiles();
    const current = new MobileAgentStorage(
      () => Promise.resolve(database),
      namespace => `${namespace}:sync`,
      files,
    );
    const bytes = Uint8Array.from({ length: 600 * 1024 }, (_, index) => index % 233);
    const reference = {
      contentHash: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
      filename: 'sync.bin',
      mimeType: 'application/octet-stream',
      size: bytes.byteLength,
    };
    const first = bytes.slice(0, 512 * 1024);
    await expect(current.stageAttachmentChunk(reference, 0, first)).resolves.toBe(first.byteLength);
    await expect(current.stageAttachmentChunk(reference, 0, first)).resolves.toBe(first.byteLength);
    await expect(current.stageAttachmentChunk(
      reference,
      first.byteLength,
      bytes.slice(first.byteLength),
    )).resolves.toBe(bytes.byteLength);

    await current.commitStagedAttachment(reference.contentHash);

    await expect(current.verifyAttachment(reference.contentHash)).resolves.toBe(true);
    await expect(current.getAttachment(reference.contentHash)).resolves.toEqual(reference);
    await expect(current.readAttachmentRange(reference.contentHash, 256 * 1024, 64 * 1024)).resolves.toEqual(
      bytes.slice(256 * 1024, 320 * 1024),
    );
    await expect(current.getVerifiedAttachmentFileUri(reference.contentHash)).resolves.toEqual({
      reference,
      uri: `memory://objects/${reference.contentHash.slice('sha256:'.length)}`,
    });
    const objectUri = `memory://objects/${reference.contentHash.slice('sha256:'.length)}`;
    const corrupted = new Uint8Array(bytes);
    corrupted[0] ^= 0xFF;
    files.files.set(objectUri, corrupted);
    await expect(current.getVerifiedAttachmentFileUri(reference.contentHash)).rejects.toThrow('mobile_attachment_hash_mismatch');
    expect(files.maximumRead).toBeLessThanOrEqual(512 * 1024);
    expect(files.maximumWrite).toBeLessThanOrEqual(512 * 1024);
  });

  it('indexes message and part attachment references and revokes them with the turn tombstone', async () => {
    const current = storage();
    const direct = {
      contentHash: `sha256:${'a'.repeat(64)}`,
      filename: 'direct.txt',
      mimeType: 'text/plain',
      size: 1,
    };
    const structured = {
      contentHash: `sha256:${'b'.repeat(64)}`,
      filename: 'structured.png',
      mimeType: 'image/png',
      size: 2,
    };
    await current.insertMessagesIfAbsent([{
      ...message('attachment-turn', 1, 'inspect attachments'),
      attachments: [direct],
      parts: [{ type: 'attachment', attachment: structured }],
    }]);

    await expect(current.conversationReferencesAttachment('conversation-1', direct.contentHash)).resolves.toBe(true);
    await expect(current.conversationReferencesAttachment('conversation-1', structured.contentHash)).resolves.toBe(true);
    await expect(current.conversationReferencesAttachment('another-conversation', direct.contentHash)).resolves.toBe(false);
    const abort = new AbortController();
    abort.abort(new Error('cancel attachment lookup'));
    await expect(current.conversationReferencesAttachment(
      'conversation-1',
      direct.contentHash,
      { signal: abort.signal },
    )).rejects.toThrow('cancel attachment lookup');

    await current.deleteTurn('conversation-1', 'attachment-turn', 'phone');
    await expect(current.conversationReferencesAttachment('conversation-1', direct.contentHash)).resolves.toBe(false);
    await expect(current.conversationReferencesAttachment('conversation-1', structured.contentHash)).resolves.toBe(false);
  });

  it('relays text and attachment references only, then pulls an independent assistant artifact from its origin in bounded RPCs', async () => {
    const remoteFiles = new InMemoryAttachmentFiles();
    const localFiles = new InMemoryAttachmentFiles();
    const source = new MobileAgentStorage(() => Promise.resolve(createTestDatabase()), undefined, remoteFiles);
    const target = new MobileAgentStorage(() => Promise.resolve(database), undefined, localFiles);
    const bytes = new Uint8Array(512 * 1024 + 23).fill(42);
    const contentHash = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const reference = { contentHash, filename: 'demo.mp4', mimeType: 'video/mp4', size: bytes.length };
    const picture = { contentHash: `sha256:${'a'.repeat(64)}`, filename: 'input.png', mimeType: 'image/png', size: 5 };
    const root = message('root', 1, 'make a video');
    const artifact = { ...message('artifact', 2, ''), turnId: root.turnId };
    await source.insertMessagesIfAbsent([
      { ...root, attachments: [picture], parts: [...root.parts, { type: 'attachment', attachment: picture }] },
      { ...artifact, attachments: [reference], parts: [{ type: 'attachment', attachment: reference }] },
    ]);
    await source.stageAttachmentChunk(reference, 0, bytes.subarray(0, 512 * 1024));
    await source.stageAttachmentChunk(reference, 512 * 1024, bytes.subarray(512 * 1024));
    await source.commitStagedAttachment(contentHash);
    const sync = mainConversationSyncStorage(source);
    expect(sync.attachmentSync).toBe('references-only');
    const page = await sync.getConversationEventPage(root.conversationId, { direction: 'forward', limit: 50 });
    await mainConversationSyncStorage(target).insertEventsIfAbsent(page.items);
    expect(await readAllMessagesForTest(target)).toMatchObject([
      { role: 'user', content: root.content, attachments: [picture] },
      { role: 'assistant', messageId: 'artifact', content: '', attachments: [reference], parts: [{ type: 'attachment', attachment: reference }] },
    ]);
    expect(localFiles.files.size).toBe(0);
    const offsets: number[] = [];
    const online = { trusted: true, trustMode: 'local-pairing', reachability: { state: 'online' } };
    const recover = mobileAttachmentRecovery(target, 'receiver', peerId =>
      createAgentDeviceRpcClient({
        peerId,
        sendRpc: async (peer, method, parameters, options) => {
          expect(peer).toBe(root.originNodeId);
          expect(method).toBe(AGENT_DEVICE_RPC_METHODS.getAttachmentChunk);
          assertAgentDeviceRpcRequest(AGENT_DEVICE_RPC_METHODS.getAttachmentChunk, parameters);
          offsets.push(parameters.offset ?? 0);
          return readConversationAttachmentChunk(source, parameters, options);
        },
      }), () => Promise.resolve([{ ...online, peerId: root.originNodeId } as Device]));
    const request = { identity: artifact, signal: new AbortController().signal };
    const unpaired = jest.fn();
    await expect(
      mobileAttachmentRecovery(target, 'receiver', unpaired, () => Promise.resolve([{ ...online, peerId: root.originNodeId, trustMode: 'cloud-account' } as Device]))(
        request,
        reference,
      ),
    ).rejects.toThrow('source_unavailable');
    expect(unpaired).not.toHaveBeenCalled();
    await recover(request, reference);
    await recover(request, reference);
    expect(offsets).toEqual([0, 512 * 1024]);
    expect(remoteFiles.maximumRead).toBeLessThanOrEqual(512 * 1024);
    expect(localFiles.maximumWrite).toBeLessThanOrEqual(512 * 1024);
    const verified = await target.getVerifiedAttachmentFileUri(contentHash);
    expect(verified).toMatchObject({ reference });
    await localFiles.delete(verified!.uri);
    expect(await target.getVerifiedAttachmentFileUri(contentHash)).toBeNull();
    await target.appendLocalEvent({
      kind: 'metadataPatch',
      eventId: 'executor',
      conversationId: root.conversationId,
      originNodeId: 'receiver',
      timestamp: 3,
      patch: { executionPeerId: 'executor' },
    });
    const attempted: Array<[string, number]> = [];
    const devices = [
      ...['receiver', root.originNodeId, 'executor'].map(peerId => ({ ...online, peerId })),
      { ...online, peerId: 'unknown', trusted: false },
      { ...online, peerId: 'cloud', trustMode: 'cloud-account' },
      { ...online, peerId: 'offline', reachability: { state: 'offline' } },
      { ...online, peerId: 'relay' },
    ] as Device[];
    const fallback = mobileAttachmentRecovery(target, 'receiver', peer => ({
      async getAttachmentChunk(range, options) {
        attempted.push([peer, range.offset ?? 0]);
        if (peer === root.originNodeId && range.offset) throw new Error('offline');
        if (peer === 'executor') return { found: false };
        return readConversationAttachmentChunk(source, range, options);
      },
    }), () => Promise.resolve(devices));
    await fallback(request, reference);
    expect(attempted).toEqual([[root.originNodeId, 0], [root.originNodeId, 524288], ['executor', 524288], ['relay', 524288]]);
    expect(await target.getVerifiedAttachmentFileUri(contentHash)).toEqual(verified);
    await target.attachmentCache.resize(0);
    expect(await target.getAttachment(contentHash)).toBeNull();
    expect(await target.conversationReferencesAttachment(root.conversationId, contentHash)).toBe(true);
    const rpc = jest.fn();
    const openStream = jest.fn().mockResolvedValue({
      sink: async (input: AsyncIterable<Uint8Array>) => {
        for await (const frame of input) expect(frame.length).toBeGreaterThan(0);
      },
      source: (async function*() {
        await Promise.resolve();
        yield Uint8Array.of(1);
        yield bytes.subarray(0, 173);
        yield bytes.subarray(173);
      })(),
      abort: jest.fn(),
      close: jest.fn(),
    });
    openStream.mockRejectedValueOnce(new Error('no_available_device_route'));
    await mobileAttachmentRecovery(target, 'receiver', () => ({ getAttachmentChunk: rpc }), () => Promise.resolve(devices), { openStream })(request, reference);
    expect(openStream).toHaveBeenCalledWith(root.originNodeId, ARTIFACT_STREAM_PROTOCOL, expect.objectContaining({ signal: expect.any(AbortSignal) as AbortSignal }));
    expect(openStream).toHaveBeenNthCalledWith(2, 'executor', ARTIFACT_STREAM_PROTOCOL, expect.objectContaining({ signal: expect.any(AbortSignal) as AbortSignal }));
    expect(rpc).not.toHaveBeenCalled();
    expect(await target.getVerifiedAttachmentFileUri(contentHash)).toEqual(verified);
    await target.attachmentCache.resize(0);
    openStream.mockRejectedValueOnce(Object.assign(new Error('old client'), { name: 'UnsupportedProtocolError' }));
    const legacy = jest.fn(readConversationAttachmentChunk.bind(undefined, source));
    await mobileAttachmentRecovery(target, 'receiver', () => ({ getAttachmentChunk: legacy }), () => Promise.resolve(devices), { openStream })(request, reference);
    expect(legacy).toHaveBeenCalledTimes(2);
    expect(await target.verifyAttachment(contentHash)).toBe(true);
    await expect(readConversationAttachmentChunk(source, { conversationId: 'other', contentHash })).rejects.toThrow('rpc_resource_not_found');
  });

  it('enforces the download budget across restarts, evicts oldest first and preserves generated and promoted content', async () => {
    const files = new InMemoryAttachmentFiles();
    const open = () => new MobileAgentStorage(() => Promise.resolve(database), undefined, files);
    const current = open();
    const signal = new AbortController().signal;
    const sample = (byte: number) => {
      const data = Uint8Array.of(byte, byte);
      const contentHash = `sha256:${createHash('sha256').update(data).digest('hex')}`;
      const reference = { contentHash, filename: 'result.png', mimeType: 'image/png', size: data.length };
      const download = (limit: number) =>
        current.attachmentCache.download(reference, limit, signal, async transferSignal => {
          await current.stageAttachmentChunk(reference, 0, data, { signal: transferSignal });
          await current.commitStagedAttachment(contentHash, { signal: transferSignal });
        });
      return { ref: reference, data, download };
    };
    const [local, first, second, third] = [1, 2, 3, 4].map(sample);
    await current.saveAttachment(local.ref, local.data);
    expect(await current.getVerifiedAttachmentFileUri(local.ref.contentHash)).not.toBeNull();
    await first.download(4);
    await second.download(4);
    await expect(third.download(1)).rejects.toThrow('cache_limit');
    expect(await current.verifyAttachment(first.ref.contentHash)).toBe(true);
    await third.download(4);
    expect(await current.getAttachment(first.ref.contentHash)).toBeNull();
    expect(await current.verifyAttachment(second.ref.contentHash)).toBe(true);
    await current.saveAttachment(second.ref, second.data);
    const reopened = open();
    await reopened.attachmentCache.resize(0);
    expect(await reopened.getAttachment(third.ref.contentHash)).toBeNull();
    for (const item of [local, second]) expect(await reopened.verifyAttachment(item.ref.contentHash)).toBe(true);
    expect(files.files.size).toBe(2);
  });

  it('reserves the full size of a partial download and protects it from simultaneous downloads', async () => {
    const files = new InMemoryAttachmentFiles();
    const current = new MobileAgentStorage(() => Promise.resolve(database), undefined, files);
    const data = Uint8Array.of(3, 4);
    const contentHash = `sha256:${createHash('sha256').update(data).digest('hex')}`;
    const reference = { contentHash, filename: 'first.pdf', mimeType: 'application/pdf', size: data.length };
    const other = { ...reference, contentHash: `sha256:${'a'.repeat(64)}` };
    const signal = new AbortController().signal;
    await current.attachmentCache.download(reference, 3, signal, async active => {
      await current.stageAttachmentChunk(reference, 0, data.slice(0, 1), { signal: active });
      await expect(current.attachmentCache.download(reference, 3, signal, jest.fn())).rejects.toThrow('download_in_progress');
      await expect(current.attachmentCache.download(other, 3, signal, async concurrent => {
        await current.stageAttachmentChunk(other, 0, data, { signal: concurrent });
      })).rejects.toThrow('cache_limit');
      expect(files.files.size).toBe(1);
      await current.stageAttachmentChunk(reference, 1, data.slice(1), { signal: active });
      await current.commitStagedAttachment(contentHash, { signal: active });
    });
    expect(await current.verifyAttachment(contentHash)).toBe(true);
  });

  it('keeps a locally uploaded file even when its bytes were already in the download cache', async () => {
    const files = new InMemoryAttachmentFiles();
    const current = new MobileAgentStorage(() => Promise.resolve(database), undefined, files);
    const data = Uint8Array.of(5, 6);
    const contentHash = `sha256:${createHash('sha256').update(data).digest('hex')}`;
    const reference = { contentHash, filename: 'remote.png', mimeType: 'image/png', size: data.length };
    await current.attachmentCache.download(reference, data.length, new AbortController().signal, async signal => {
      await current.stageAttachmentChunk(reference, 0, data, { signal });
      await current.commitStagedAttachment(contentHash, { signal });
    });
    const context = { ownerPeerId: 'phone' };
    const { uploadId, conversationId } = await current.beginAttachmentUpload({
      conversationId: 'conversation-upload',
      filename: 'local.png',
      mimeType: reference.mimeType,
      totalBytes: data.length,
      requestId: 'begin',
    }, context);
    await current.writeAttachmentUploadChunk({
      uploadId,
      conversationId,
      data,
      offset: 0,
      byteLength: data.length,
      requestId: 'write',
    }, context);
    await current.commitAttachmentUpload({
      uploadId,
      conversationId,
      sha256: contentHash,
      size: data.length,
      requestId: 'commit',
    }, context);
    await current.attachmentCache.resize(0);
    expect(await current.getAttachment(contentHash)).toEqual({ ...reference, filename: 'local.png' });
    expect(await current.verifyAttachment(contentHash)).toBe(true);
  });

  it('clears partially downloaded files and aborts active writes without clearing unrelated files', async () => {
    const files = new InMemoryAttachmentFiles();
    const current = new MobileAgentStorage(() => Promise.resolve(database), undefined, files);
    const reference = { contentHash: `sha256:${'b'.repeat(64)}`, filename: 'report.pdf', mimeType: 'application/pdf', size: 4 };
    const unrelated = await files.createTemporary('unrelated');
    const transfer = current.attachmentCache.download(reference, 4, new AbortController().signal, async signal => {
      await current.stageAttachmentChunk(reference, 0, Uint8Array.of(1), { signal });
      expect(files.files.size).toBe(2);
      await current.attachmentCache.resize(0);
      expect(signal.aborted).toBe(true);
      await current.stageAttachmentChunk(reference, 1, Uint8Array.of(2), { signal });
    });
    await expect(transfer).rejects.toThrow();
    expect([...files.files.keys()]).toEqual([unrelated]);
  });

  it.each(['blob', 'base64'])('promotes a legacy SQLite %s on demand using bounded reads, including unaligned ranges', async encoding => {
    const files = new InMemoryAttachmentFiles();
    const current = new MobileAgentStorage(() => Promise.resolve(database), undefined, files);
    const bytes = Uint8Array.from({ length: 512 * 1024 + 5 }, (_, index) => index % 253);
    const contentHash = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const reference = { contentHash, filename: 'demo.mp4', mimeType: 'video/mp4', size: bytes.length };
    await current.saveAttachment(reference, bytes);
    if (encoding === 'base64') {
      await database.runAsync('UPDATE attachments SET data = ? WHERE contentHash = ?', [Buffer.from(bytes).toString('base64'), contentHash]);
    }
    expect(await current.readAttachmentRange(contentHash, 5, 10)).toEqual(bytes.slice(5, 15));
    expect(await current.verifyAttachment(contentHash)).toBe(true);
    expect(files.writes).toBe(0);
    expect(await current.getVerifiedAttachmentFileUri(contentHash)).toMatchObject({ reference });
    expect(files.writes).toBe(2);
    expect(files.maximumWrite).toBe(512 * 1024);
  });

  it('replays an interrupted multi-chunk download from zero, rejects conflicting bytes and drops failed verification', async () => {
    const files = new InMemoryAttachmentFiles();
    const current = new MobileAgentStorage(() => Promise.resolve(database), undefined, files);
    const chunk = new Uint8Array(512 * 1024).fill(42);
    const reference = { contentHash: `sha256:${'a'.repeat(64)}`, filename: 'demo.mp4', mimeType: 'video/mp4', size: 2 * chunk.length + 1 };
    await current.stageAttachmentChunk(reference, 0, chunk);
    await current.stageAttachmentChunk(reference, chunk.length, chunk);
    const cancelled = new AbortController();
    cancelled.abort(new Error('cancelled'));
    await expect(current.stageAttachmentChunk(reference, 2 * chunk.length, Uint8Array.of(1), { signal: cancelled.signal })).rejects.toThrow('cancelled');
    await expect(current.stageAttachmentChunk(reference, 0, chunk)).resolves.toBe(2 * chunk.length);
    await expect(current.stageAttachmentChunk(reference, 0, Uint8Array.of(1))).rejects.toThrow('conflict');
    expect(files.writes).toBe(2);
    await current.stageAttachmentChunk(reference, 2 * chunk.length, Uint8Array.of(1));
    await expect(current.commitStagedAttachment(reference.contentHash)).rejects.toThrow('hash_mismatch');
    expect(files.files.size).toBe(0);
    expect(await current.getAttachment(reference.contentHash)).toBeNull();
  });

  it('allows large file-backed references without raising the transfer window or allocating the declared file', async () => {
    const files = new InMemoryAttachmentFiles();
    const current = new MobileAgentStorage(() => Promise.resolve(database), undefined, files);
    const reference = { contentHash: `sha256:${'a'.repeat(64)}`, filename: 'demo.mp4', mimeType: 'video/mp4', size: 2 ** 31 - 1 };
    await expect(current.stageAttachmentChunk({ ...reference, size: 2 ** 31 }, 0, Uint8Array.of(1))).rejects.toThrow('invalid_reference');
    await expect(current.stageAttachmentChunk(reference, 0, new Uint8Array(512 * 1024 + 1))).rejects.toThrow('invalid_staged_chunk');
    await expect(current.stageAttachmentChunk(reference, 0, Uint8Array.of(1))).resolves.toBe(1);
    expect(files.maximumWrite).toBe(1);
  });

  it('revokes a deleted message even while another turn references the same file', async () => {
    const current = storage();
    const attachment = { contentHash: `sha256:${'a'.repeat(64)}`, filename: 'demo.html', mimeType: 'text/html', size: 2 };
    await current.insertMessagesIfAbsent([
      { ...message('user', 1), attachments: [attachment] },
      { ...message('artifact', 2), parts: [{ type: 'attachment', attachment }] },
    ]);
    await current.deleteTurn('conversation-1', 'user', 'phone');
    await expect(current.conversationReferencesAttachment('conversation-1', attachment.contentHash, { messageId: 'user' })).resolves.toBe(false);
    await expect(current.conversationReferencesAttachment('conversation-1', attachment.contentHash, { messageId: 'artifact' })).resolves.toBe(true);
  });

  it('merges UI snapshots without deleting messages received from sync', async () => {
    const current = storage();
    await current.insertMessagesIfAbsent([
      message('local-user', 1, 'Build the game'),
      message('synced-result', 2, 'Remote result'),
    ]);

    await current.replaceMessages('conversation-1', [message('local-user', 1, 'Build the game')]);

    await expect(readAllMessagesForTest(current)).resolves.toEqual([
      message('local-user', 1, 'Build the game'),
      message('synced-result', 2, 'Remote result'),
    ]);
  });

  it('revision-fences ordinary message-page continuation across concurrent mutations', async () => {
    const current = storage();
    await current.insertMessagesIfAbsent([
      { ...message('page-user', 1), turnId: 'page-user' },
      { ...message('page-answer', 2), turnId: 'page-user' },
      { ...message('page-later', 3), role: 'user', turnId: 'page-later' },
    ]);
    const first = await current.getMessagePage('conversation-1', {
      limit: 2,
      maxBytes: 128 * 1024,
    });
    if (first.reset || !first.startCursor) throw new Error('unexpected initial page');
    await current.insertMessagesIfAbsent([{
      ...message('remote-latest', 4),
      role: 'assistant',
      turnId: 'page-later',
    }]);
    await expect(current.getMessagePage('conversation-1', {
      before: first.startCursor,
      expectedRevision: first.revision,
      limit: 2,
      maxBytes: 128 * 1024,
    })).resolves.toMatchObject({
      reset: true,
      conversationId: 'conversation-1',
    });

    const fresh = await current.getMessagePage('conversation-1', {
      limit: 2,
      maxBytes: 128 * 1024,
    });
    if (fresh.reset || !fresh.startCursor) throw new Error('unexpected fresh page');
    await expect(current.getMessagePage('conversation-1', {
      before: { ...fresh.startCursor, messageId: 'missing-cursor' },
      expectedRevision: fresh.revision,
      limit: 2,
      maxBytes: 128 * 1024,
    })).resolves.toEqual({
      reset: true,
      conversationId: 'conversation-1',
      revision: fresh.revision,
    });
  });

  it('atomically assigns both causal counters and restores them after restart', async () => {
    const current = storage();
    await current.insertMessagesIfAbsent([{
      ...message('synced-high-water', 41),
      originSequence: 1,
    }]);
    const draft = (messageId: string) => ({
      messageId,
      turnId: messageId,
      conversationId: 'conversation-1',
      originNodeId: 'phone',
      timestamp: 42,
      role: 'user' as const,
      parts: [{ type: 'text' as const, text: messageId }],
      content: messageId,
    });
    await expect(Promise.all([
      current.appendLocalMessage(draft('local-2')),
      current.appendLocalMessage(draft('local-3')),
    ])).resolves.toEqual([
      expect.objectContaining({ lamportClock: 42, originSequence: 2 }),
      expect.objectContaining({ lamportClock: 43, originSequence: 3 }),
    ]);

    const reloaded = storage();
    await expect(reloaded.createMessage('conversation-1', 'user', 'continue', 'phone')).resolves.toMatchObject({
      lamportClock: 44,
      originNodeId: 'phone',
      originSequence: 4,
    });
  });

  it('persists causal clocks for metadata and tombstone events, not only visible messages', async () => {
    const current = storage();
    const metadata: ConversationEvent = {
      conversationId: 'conversation-1',
      eventId: 'remote-metadata',
      kind: 'metadataPatch',
      lamportClock: 50,
      originNodeId: 'desktop',
      originSequence: 1,
      patch: { title: 'Remote title' },
      timestamp: 50,
    };
    await current.insertEventsIfAbsent([metadata]);
    await expect(current.getMaxLamportClockForConversation('conversation-1')).resolves.toBe(50);

    const tombstone = await current.deleteTurn('conversation-1', 'missing-turn', 'phone');
    expect(tombstone).toMatchObject({ lamportClock: 51, originNodeId: 'phone', originSequence: 1 });

    const reloaded = storage();
    await expect(reloaded.createMessage('conversation-1', 'user', 'after control events', 'phone')).resolves.toMatchObject({
      lamportClock: 52,
      originNodeId: 'phone',
      originSequence: 2,
    });
  });

  it('rejects two different messages that claim the same origin sequence', async () => {
    const current = storage();
    await current.insertMessagesIfAbsent([{ ...message('first', 1), originSequence: 1 }]);
    await expect(current.insertMessagesIfAbsent([{ ...message('conflict', 2), originSequence: 1 }]))
      .rejects.toThrow('origin_sequence_conflict');
  });

  it('rolls both local counters back when the atomic append fails', async () => {
    const current = storage();
    const draft = {
      messageId: 'stable-id',
      turnId: 'stable-id',
      conversationId: 'conversation-1',
      originNodeId: 'phone',
      timestamp: 1,
      role: 'user' as const,
      parts: [{ type: 'text' as const, text: 'first' }],
      content: 'first',
    };
    await expect(current.appendLocalMessage(draft)).resolves.toMatchObject({ lamportClock: 1, originSequence: 1 });
    await expect(current.appendLocalMessage({ ...draft, content: 'duplicate' })).rejects.toThrow();
    await expect(current.appendLocalMessage({ ...draft, messageId: 'next', turnId: 'next', timestamp: 2 })).resolves.toMatchObject({
      lamportClock: 2,
      originSequence: 2,
    });
  });

  it('reports only gap-free per-origin frontiers for synchronization', async () => {
    const current = storage();
    await current.insertMessagesIfAbsent([
      { ...message('sequence-1', 1), originSequence: 1 },
      { ...message('sequence-3', 3), originSequence: 3 },
    ]);
    await expect(current.getEventVersionFrontiersForKeys([{
      conversationId: 'conversation-1',
      originNodeId: 'phone',
    }])).resolves.toEqual([{
      conversationId: 'conversation-1',
      originNodeId: 'phone',
      maxContiguousOriginSequence: 1,
    }]);
    await current.insertMessagesIfAbsent([{ ...message('sequence-2', 2), originSequence: 2 }]);
    await expect(current.getEventVersionFrontiersForKeys([{
      conversationId: 'conversation-1',
      originNodeId: 'phone',
    }])).resolves.toEqual([{
      conversationId: 'conversation-1',
      originNodeId: 'phone',
      maxContiguousOriginSequence: 3,
    }]);
  });

  it('opens a bounded page and indexed timeline for 100,000 messages', async () => {
    let checkpointRebuildCount = 0;
    database = createTestDatabase(source => {
      if (source.includes('WITH ordered AS') && source.includes('INSERT INTO conversation_timeline_v2_checkpoints')) {
        checkpointRebuildCount += 1;
      }
    });
    const current = storage();
    const messages: ChatMessage[] = Array.from({ length: 100_000 }, (_, index) => {
      const turnId = `turn-${Math.floor(index / 2).toString().padStart(6, '0')}`;
      return {
        messageId: index % 2 === 0 ? turnId : `m-${index.toString().padStart(6, '0')}`,
        turnId,
        conversationId: 'conversation-1',
        originNodeId: index % 2 === 0 ? 'phone' : 'desktop',
        originSequence: Math.floor(index / 2) + 1,
        timestamp: index,
        lamportClock: index + 1,
        role: index % 2 === 0 ? 'user' : 'assistant',
        parts: [{ type: 'text', text: `${index % 2 === 0 ? 'prompt' : 'answer'} ${index}` }],
        content: `${index % 2 === 0 ? 'prompt' : 'answer'} ${index}`,
      };
    });
    await current.insertMessagesIfAbsent(messages.reverse());

    const tail = await current.getMessagePage('conversation-1', { limit: 50, maxBytes: 256 * 1024 });
    if (tail.reset) throw new Error('unexpected message-page reset');
    expect(tail.items).toHaveLength(50);
    expect(tail.items[0]?.content).toBe('prompt 99950');
    expect(tail.hasMoreBefore).toBe(true);
    expect(tail.hasMoreAfter).toBe(false);

    const timeline = await current.getConversationTimelinePage('conversation-1', { limit: 50, maxBytes: 128 * 1024 });
    expect(timeline).toMatchObject({ reset: false, totalMessages: 100_000, totalTurns: 50_000, totalEntries: 100_000 });
    if (timeline.reset) throw new Error('unexpected timeline reset');
    expect(timeline.items).toHaveLength(50);
    expect(timeline.items.at(-1)?.turnIndex).toBe(49_999);
    const firstTimeline = await current.getConversationTimelinePage('conversation-1', {
      aroundEntryIndex: 0,
      expectedRevision: timeline.revision,
      limit: 50,
      maxBytes: 128 * 1024,
    });
    if (firstTimeline.reset) throw new Error('unexpected timeline reset');
    expect(firstTimeline.items[0]).toMatchObject({
      entryIndex: 0,
      messageId: 'turn-000000',
      turnId: 'turn-000000',
      role: 'user',
      actorId: 'phone',
      actorLabel: 'phone',
      preview: 'prompt 0',
    });
    const firstEntry = firstTimeline.items.at(0);
    if (!firstEntry || firstEntry.kind !== 'message') throw new Error('missing first message');
    const seekStartedAt = Date.now();
    const firstWindow = await current.getMessageWindowAround('conversation-1', {
      expectedRevision: firstTimeline.revision,
      focus: { kind: 'timeline-entry', entryId: firstEntry.entryId, cursor: firstEntry.cursor },
      maxMessages: 50,
      maxBytes: 256 * 1024,
    });
    if (firstWindow.reset) throw new Error('unexpected message-window reset');
    expect(firstWindow.items.slice(0, 2)).toEqual([
      expect.objectContaining({ content: 'prompt 0' }),
      expect.objectContaining({ content: 'answer 1' }),
    ]);
    expect(Date.now() - seekStartedAt).toBeLessThan(500);
    const randomSeekStartedAt = Date.now();
    for (let index = 0; index < 32; index += 1) {
      const target = (index * 7_919) % 50_000;
      const randomPage = await current.getConversationTimelinePage('conversation-1', {
        aroundEntryIndex: target,
        expectedRevision: timeline.revision,
        limit: 50,
        maxBytes: 128 * 1024,
      });
      if (randomPage.reset) throw new Error('unexpected random timeline reset');
      expect(randomPage.items.some(entry => entry.entryIndex === target)).toBe(true);
    }
    expect(Date.now() - randomSeekStartedAt).toBeLessThan(2_500);
    const queryPlan = await database.getAllAsync<{ detail: string }>(
      `EXPLAIN QUERY PLAN SELECT * FROM conversation_timeline_v2_entries
       WHERE conversationId = ? AND timestamp < ?
       ORDER BY timestamp DESC, lamportClock DESC, originNodeId DESC, entryId DESC LIMIT ?`,
      ['conversation-1', 99_999, 64],
    );
    expect(queryPlan.some(row => row.detail.includes('conversation_timeline_v2_order'))).toBe(true);
    const checkpointPlan = await database.getAllAsync<{ detail: string }>(
      `EXPLAIN QUERY PLAN SELECT * FROM conversation_timeline_v2_checkpoints
       WHERE conversationId = ? AND entryIndex <= ? ORDER BY entryIndex DESC LIMIT 1`,
      ['conversation-1', 49_000],
    );
    expect(checkpointPlan.some(row => row.detail.includes('sqlite_autoindex_conversation_timeline_v2_checkpoints_1'))).toBe(true);
    checkpointRebuildCount = 0;
    const historicalEvents: ConversationEvent[] = Array.from({ length: 128 }, (_, index) => {
      const turnId = `archive-turn-${index.toString().padStart(3, '0')}`;
      return {
        conversationId: 'conversation-1',
        eventId: turnId,
        kind: 'message',
        lamportClock: 200_001 + index,
        message: {
          content: `archive prompt ${index}`,
          messageId: turnId,
          role: 'user',
          turnId,
          parts: [{ type: 'text', text: `archive prompt ${index}` }],
        },
        originNodeId: 'archive',
        originSequence: index + 1,
        timestamp: index * 2 + 1,
      };
    });
    const historicalMergeStartedAt = Date.now();
    await current.insertEventsIfAbsent(historicalEvents);
    expect(checkpointRebuildCount).toBe(1);
    expect(Date.now() - historicalMergeStartedAt).toBeLessThan(2_500);
    await expect(current.getEventVersionFrontiersForKeys([
      { conversationId: 'conversation-1', originNodeId: 'desktop' },
      { conversationId: 'conversation-1', originNodeId: 'phone' },
    ])).resolves.toEqual([
      { conversationId: 'conversation-1', originNodeId: 'desktop', maxContiguousOriginSequence: 50_000 },
      { conversationId: 'conversation-1', originNodeId: 'phone', maxContiguousOriginSequence: 50_000 },
    ]);

    const appendStartedAt = Date.now();
    await current.createMessage('conversation-1', 'user', 'tail append', 'phone');
    expect(Date.now() - appendStartedAt).toBeLessThan(500);
    await expect(current.getMessageWindowAround('conversation-1', {
      expectedRevision: firstTimeline.revision,
      focus: { kind: 'timeline-entry', entryId: firstEntry.entryId, cursor: firstEntry.cursor },
      maxMessages: 50,
      maxBytes: 256 * 1024,
    })).resolves.toMatchObject({ reset: true });
  }, 30_000);

  it('pages the raw event audit log by opaque causal cursor and requested ranges', async () => {
    const current = storage();
    const emptyPage = await current.getConversationEventPage('conversation-1', { direction: 'forward', limit: 2 });
    expect(emptyPage).toStrictEqual({ items: [], hasMoreBefore: false, hasMoreAfter: false });
    expect(Reflect.ownKeys(emptyPage)).not.toContain('startCursor');
    expect(Reflect.ownKeys(emptyPage)).not.toContain('endCursor');
    expect(JSON.parse(JSON.stringify(emptyPage))).toStrictEqual(emptyPage);

    const events: ConversationEvent[] = Array.from({ length: 5 }, (_, index) => ({
      conversationId: 'conversation-1',
      eventId: `desktop-${index + 1}`,
      kind: 'message',
      lamportClock: index + 1,
      message: {
        messageId: `desktop-${index + 1}`,
        turnId: `desktop-${index + 1}`,
        role: 'user',
        parts: [{ type: 'text', text: `event ${index + 1}` }],
        content: `event ${index + 1}`,
      },
      originNodeId: 'desktop',
      originSequence: index + 1,
      timestamp: index + 1,
    }));
    await current.insertEventsIfAbsent(events);
    const ranges = [{ originNodeId: 'desktop', fromExclusive: 1, toInclusive: 4 }];
    const firstPage = await current.getConversationEventPage('conversation-1', { direction: 'forward', limit: 2, ranges });
    expect(firstPage.items.map(event => event.originSequence)).toEqual([2, 3]);
    expect(firstPage.hasMoreAfter).toBe(true);
    const secondPage = await current.getConversationEventPage('conversation-1', {
      after: firstPage.endCursor,
      direction: 'forward',
      limit: 2,
      ranges,
    });
    expect(secondPage.items.map(event => event.originSequence)).toEqual([4]);
    expect(secondPage.hasMoreAfter).toBe(false);
  });

  it('validates a complete synchronized batch before opening the write transaction', async () => {
    const current = storage();
    const valid: ConversationEvent = {
      conversationId: 'conversation-1',
      eventId: 'valid-prefix',
      kind: 'message',
      lamportClock: 1,
      message: { messageId: 'valid-prefix', turnId: 'valid-prefix', role: 'user', parts: [{ type: 'text', text: 'valid' }], content: 'valid' },
      originNodeId: 'desktop',
      originSequence: 1,
      timestamp: 1,
    };
    const invalid = {
      ...valid,
      eventId: 'invalid-tail',
      lamportClock: 2,
      message: {
        ...valid.message,
        messageId: 'invalid-tail',
        metadata: { nonJsonValue: BigInt(1) },
      },
      originSequence: 2,
      timestamp: 2,
    } as unknown as ConversationEvent;

    await expect(current.insertEventsIfAbsent([valid, invalid])).rejects.toThrow('invalid canonical conversation event');
    await expect(current.getConversationEventPage('conversation-1', { direction: 'forward', limit: 10 }))
      .resolves.toMatchObject({ items: [] });
  });

  it('never evaluates accessors while rejecting synchronized events', async () => {
    const current = storage();
    const read = jest.fn(() => 'credential');
    const metadata = Object.defineProperty({}, 'secret', { enumerable: true, get: read });
    const invalid = {
      conversationId: 'conversation-1',
      eventId: 'accessor',
      kind: 'message',
      lamportClock: 1,
      message: { messageId: 'accessor', turnId: 'accessor', role: 'user', parts: [{ type: 'text', text: 'invalid' }], content: 'invalid', metadata },
      originNodeId: 'desktop',
      originSequence: 1,
      timestamp: 1,
    } as unknown as ConversationEvent;

    await expect(current.insertEventsIfAbsent([invalid])).rejects.toThrow('invalid canonical conversation event');
    expect(read).not.toHaveBeenCalled();
  });

  it('revalidates persisted audit events before returning them across the host boundary', async () => {
    const current = storage();
    await current.getConversationEventPage('conversation-1', { direction: 'forward', limit: 1 });
    await database.runAsync(
      `INSERT INTO conversation_events (
        conversationId, eventId, originNodeId, originSequence, timestamp, lamportClock, kind, targetTurnId, eventJson
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'conversation-1',
        'corrupt',
        'desktop',
        1,
        1,
        1,
        'message',
        null,
        JSON.stringify({
          conversationId: 'conversation-1',
          eventId: 'corrupt',
          kind: 'message',
          lamportClock: 1,
          message: { messageId: 'different-id', turnId: 'corrupt', role: 'user', parts: [{ type: 'text', text: 'corrupt' }], content: 'corrupt' },
          originNodeId: 'desktop',
          originSequence: 1,
          timestamp: 1,
        }),
      ],
    );

    await expect(current.getConversationEventPage('conversation-1', { direction: 'forward', limit: 10 }))
      .rejects.toThrow('invalid canonical conversation event');
  });

  it('keeps giant tool output out of the React Native paging bridge until explicit detail access', async () => {
    const current = storage();
    const giant = 'x'.repeat(4 * 1024 * 1024);
    const toolMessage: ChatMessage = {
      ...message('giant-tool', 1, giant),
      role: 'tool',
      turnId: 'giant-turn',
    };
    await current.insertMessagesIfAbsent([toolMessage]);

    const page = await current.getMessagePage('conversation-1', { limit: 50, maxBytes: 256 * 1024 });
    if (page.reset) throw new Error('unexpected message-page reset');
    expect(page.items).toHaveLength(1);
    expect(Buffer.byteLength(JSON.stringify(page.items[0]), 'utf8')).toBeLessThan(2048);
    expect(page.items[0]?.content.length).toBeLessThan(giant.length);
    expect(page.items[0]?.metadata).toMatchObject({
      displayTruncation: {
        truncated: true,
        capability: 'detail',
        contentTruncated: true,
      },
    });
    await expect(current.getMessageById('conversation-1', 'giant-tool')).resolves.toMatchObject({ content: giant });
    await expect(current.getMessageIdentity('conversation-1', 'giant-tool')).resolves.toEqual({
      messageId: 'giant-tool',
      timestamp: 1,
      lamportClock: 1,
      originNodeId: 'phone',
    });
    const firstRange = await current.readMessageDetailRange('conversation-1', 'giant-tool', 0, 256 * 1024);
    expect(firstRange).toMatchObject({ found: true, offset: 0 });
    if (!firstRange.found) throw new Error('expected giant message detail range');
    expect(firstRange.bytes.byteLength).toBe(256 * 1024);
    expect(firstRange.totalBytes).toBeGreaterThan(firstRange.bytes.byteLength);
  });

  it('streams a 64 MiB persisted detail through indexed 256 KiB SQLite BLOB ranges', async () => {
    let rawDatabase!: Database.Database;
    const querySources: string[] = [];
    database = createTestDatabase(
      undefined,
      source => querySources.push(source),
      created => {
        rawDatabase = created;
      },
    );
    const current = storage();
    await current.listConversationsPage({ limit: 1, maxBytes: 1024 });

    const hugeMessage: ChatMessage = {
      conversationId: 'large-detail-conversation',
      content: 'q'.repeat(64 * 1024 * 1024),
      lamportClock: 1,
      messageId: 'large-detail-message',
      originNodeId: 'large-detail-origin',
      originSequence: 1,
      role: 'tool',
      parts: [],
      timestamp: 1,
      turnId: 'large-detail-turn',
    };
    // Keys above are deliberately in canonical lexical order. Avoid routing
    // this synthetic range-port fixture through the 15 MiB event ingress.
    const canonicalJson = JSON.stringify(hugeMessage);
    const canonicalBytes = Buffer.from(canonicalJson, 'utf8');
    const displayJson = JSON.stringify({ ...hugeMessage, content: 'large detail' });
    rawDatabase.prepare(
      `INSERT INTO messages (
         conversationId, messageId, turnId, originNodeId, originSequence, timestamp,
         lamportClock, role, content, metadataJson, messageJson, displayJson, displayBytes, visible
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      hugeMessage.conversationId,
      hugeMessage.messageId,
      hugeMessage.turnId,
      hugeMessage.originNodeId,
      hugeMessage.originSequence,
      hugeMessage.timestamp,
      hugeMessage.lamportClock,
      hugeMessage.role,
      '',
      null,
      canonicalJson,
      displayJson,
      Buffer.byteLength(displayJson, 'utf8'),
      1,
    );

    const rangeBytes = 256 * 1024;
    let offset = 0;
    while (offset < canonicalBytes.byteLength) {
      const range = await current.readMessageDetailRange(
        hugeMessage.conversationId,
        hugeMessage.messageId,
        offset,
        rangeBytes,
      );
      if (!range.found) throw new Error('large detail disappeared during range read');
      expect(range.totalBytes).toBe(canonicalBytes.byteLength);
      expect(range.offset).toBe(offset);
      expect(range.bytes.byteLength).toBeLessThanOrEqual(rangeBytes);
      expect(Buffer.from(range.bytes).equals(canonicalBytes.subarray(offset, offset + range.bytes.byteLength))).toBe(true);
      offset += range.bytes.byteLength;
    }
    expect(offset).toBe(canonicalBytes.byteLength);

    const eof = await current.readMessageDetailRange(
      hugeMessage.conversationId,
      hugeMessage.messageId,
      canonicalBytes.byteLength,
      rangeBytes,
    );
    expect(eof).toMatchObject({ found: true, offset: canonicalBytes.byteLength, totalBytes: canonicalBytes.byteLength });
    if (!eof.found) throw new Error('expected exact-EOF detail range');
    expect(eof.bytes).toHaveLength(0);
    await expect(current.readMessageDetailRange(
      hugeMessage.conversationId,
      hugeMessage.messageId,
      canonicalBytes.byteLength + 1,
      rangeBytes,
    )).rejects.toThrow('message_detail_range_offset_exceeds_total');
    await expect(current.readMessageDetailRange(
      hugeMessage.conversationId,
      hugeMessage.messageId,
      0,
      rangeBytes + 1,
    )).rejects.toThrow('invalid_message_detail_range_byte_budget');
    await expect(current.readMessageDetailRange('missing', 'missing', 0, rangeBytes)).resolves.toEqual({ found: false });

    const abort = new AbortController();
    abort.abort(new Error('cancel detail range'));
    await expect(current.readMessageDetailRange(
      hugeMessage.conversationId,
      hugeMessage.messageId,
      0,
      rangeBytes,
      { signal: abort.signal },
    )).rejects.toThrow('cancel detail range');
    const rangeQueries = querySources.filter(source => source.includes('substr(CAST(messageJson AS BLOB)'));
    expect(rangeQueries.length).toBeGreaterThan(250);
    expect(rangeQueries.every(source => !/SELECT\s+messageJson\s+FROM/i.test(source))).toBe(true);
  });

  it('reads the exact durable user-root payload for retry instead of a resident projection', async () => {
    const current = storage();
    const original: ChatMessage = {
      ...message('retry-source-turn', 1, 'r'.repeat(1024 * 1024)),
      metadata: { durable: true },
      parts: [{ type: 'text', text: 'structured retry payload' }],
    };
    await current.insertMessagesIfAbsent([original]);
    const projected = await current.getMessagePage('conversation-1', {
      direction: 'backward',
      limit: 1,
      maxBytes: 256 * 1024,
    });
    if (projected.reset) throw new Error('unexpected retry projection reset');
    expect(projected.items[0]?.content.length).toBeLessThan(original.content.length);
    await expect(current.getUserMessageForTurn('conversation-1', original.turnId)).resolves.toEqual(original);

    const abort = new AbortController();
    abort.abort(new Error('cancel retry payload read'));
    await expect(current.getUserMessageForTurn(
      'conversation-1',
      original.turnId,
      { signal: abort.signal },
    )).rejects.toThrow('cancel retry payload read');
    await current.deleteTurn('conversation-1', original.turnId, 'phone');
    await expect(current.getUserMessageForTurn('conversation-1', original.turnId)).resolves.toBeNull();
  });

  it('resolves restart identity from durable latest rows when the resident tail contains no user', async () => {
    const current = storage();
    const user = message('durable-restart-turn', 1, 'old user outside resident tail');
    const responses = Array.from({ length: 60 }, (_, index): ChatMessage => ({
      ...message(`durable-response-${index}`, index + 2, `response ${index}`),
      originNodeId: `response-node-${index}`,
      originSequence: 1,
      role: 'assistant',
      turnId: user.turnId,
    }));
    await current.insertMessagesIfAbsent([user, ...responses]);

    const resident = await current.getMessagePage('conversation-1', {
      direction: 'backward',
      limit: 50,
      maxBytes: 256 * 1024,
    });
    if (resident.reset) throw new Error('unexpected durable restart projection reset');
    expect(resident.items).toHaveLength(50);
    expect(resident.items.some(item => item.role === 'user')).toBe(false);
    await expect(current.getLatestVisibleTurnId('conversation-1')).resolves.toBe(user.turnId);

    const abort = new AbortController();
    abort.abort(new Error('cancel latest turn lookup'));
    await expect(current.getLatestVisibleTurnId('conversation-1', { signal: abort.signal }))
      .rejects.toThrow('cancel latest turn lookup');
  });

  it('rejects message page limits above the Core hard maximum', async () => {
    const current = storage();
    await expect(current.getMessagePage('conversation-1', {
      direction: 'backward',
      limit: 81,
      maxBytes: 256 * 1024,
    })).rejects.toThrow('invalid_conversation_message_page_options');
  });

  it('uses one JSON frontier binding for more than 999 origins', async () => {
    const current = storage();
    await current.insertMessagesIfAbsent([message('tail', 1, 'tail')]);
    const coveredVersion = Object.fromEntries(
      Array.from({ length: 1_200 }, (_, index) => [`remote-${index}`, 1]),
    );
    await expect(current.getMessagePage('conversation-1', {
      afterCoveredVersion: coveredVersion,
      direction: 'forward',
      limit: 50,
      maxBytes: 256 * 1024,
    })).resolves.toMatchObject({ items: [expect.objectContaining({ messageId: 'tail', content: 'tail' })] });
  });

  it('returns only dominating durable summaries and the uncovered version-vector tail', async () => {
    const current = storage();
    const first = message('first', 1, 'old user');
    const second = { ...message('second', 2, 'old answer'), role: 'assistant' as const };
    const third = { ...message('third', 3, 'middle user'), role: 'user' as const };
    const fourth = { ...message('fourth', 4, 'middle answer'), role: 'assistant' as const };
    const summary1: ConversationEvent = {
      conversationId: 'conversation-1',
      eventId: 'summary-1',
      kind: 'compaction',
      mode: 'summary',
      lamportClock: 100,
      originNodeId: 'compactor',
      originSequence: 1,
      timestamp: 100,
      boundary: {
        version: 2,
        coveredVersion: { phone: 2 },
        coveredMessageCountByOrigin: { phone: 2 },
        coveredUserTurnCountByOrigin: { phone: 1 },
        droppedMessageCount: 2,
        droppedTurnCount: 1,
      },
      summary: { turnId: 'summary-turn-1', content: 'first summary' },
    };
    const summary2: ConversationEvent = {
      conversationId: 'conversation-1',
      eventId: 'summary-2',
      kind: 'compaction',
      mode: 'summary',
      lamportClock: 200,
      originNodeId: 'compactor',
      originSequence: 2,
      timestamp: 200,
      boundary: {
        version: 2,
        coveredVersion: { phone: 4, compactor: 1 },
        coveredMessageCountByOrigin: { phone: 4 },
        coveredUserTurnCountByOrigin: { phone: 2 },
        droppedMessageCount: 4,
        droppedTurnCount: 2,
        previousSummaryMessageIds: [summary1.eventId],
      },
      summary: { turnId: 'summary-turn-2', content: 'newest summary' },
    };
    const latest = { ...message('latest', 5, 'continue'), role: 'user' as const, turnId: 'latest' };
    await current.insertMessagesIfAbsent([first, second, third, fourth, latest]);
    await current.insertEventsIfAbsent([summary1, summary2]);

    await expect(current.getRetainedCompactionControls('conversation-1', {
      limit: 32,
      maxBytes: 1024 * 1024,
    })).resolves.toMatchObject({
      items: [expect.objectContaining({ eventId: 'summary-2', kind: 'compaction' })],
    });
    const uncovered = await current.getMessagePage('conversation-1', {
      afterCoveredVersion: summary2.boundary.coveredVersion,
      direction: 'forward',
      limit: 50,
      maxBytes: 256 * 1024,
    });
    if (uncovered.reset) throw new Error('unexpected uncovered-tail reset');
    expect(uncovered.items).toEqual([expect.objectContaining({ messageId: latest.messageId, content: latest.content })]);
    const summaries = await current.getConversationTimelinePage('conversation-1', { limit: 50, maxBytes: 128 * 1024 });
    if (summaries.reset) throw new Error('unexpected timeline reset');
    expect(summaries.items.filter(anchor => anchor.kind === 'compaction')).toHaveLength(2);
  });

  it('persists tombstones and prevents late synchronized messages from resurrecting a turn', async () => {
    const current = storage();
    const user = message('delete-user', 1, 'private');
    const assistant = { ...message('delete-assistant', 2, 'answer'), turnId: user.messageId };
    await current.insertMessagesIfAbsent([user, assistant]);
    await current.deleteTurn('conversation-1', user.messageId, 'phone');
    await expect(readAllMessagesForTest(current)).resolves.toEqual([]);

    const lateEvent: ConversationEvent = {
      conversationId: 'conversation-1',
      eventId: 'late-tool',
      kind: 'message',
      lamportClock: 20,
      message: { messageId: 'late-tool', turnId: user.messageId, role: 'tool', parts: [{ type: 'text', text: 'late' }], content: 'late' },
      originNodeId: 'desktop',
      originSequence: 1,
      timestamp: 20,
    };
    await current.insertEventsIfAbsent([lateEvent]);
    await expect(readAllMessagesForTest(current)).resolves.toEqual([]);
    const audit = await current.getConversationEventPage('conversation-1', { direction: 'forward', limit: 20 });
    expect(audit.items.filter(event => event.kind === 'message')).toHaveLength(3);
    expect(audit.items.filter(event => event.kind === 'tombstone')).toHaveLength(1);
    const deletedTimeline = await current.getConversationTimelinePage('conversation-1', { limit: 50, maxBytes: 128 * 1024 });
    if (deletedTimeline.reset) throw new Error('unexpected timeline reset');
    expect(deletedTimeline.items).toEqual([]);
  });

  it('atomically seeks message and compaction windows and resets stale revisions', async () => {
    const current = storage();
    const user = { ...message('seek-turn', 1, 'remember this point'), turnId: 'seek-turn' };
    const assistant = { ...message('seek-answer', 2, 'bounded answer'), turnId: 'seek-turn' };
    const later = { ...message('later-turn', 3, 'later prompt'), role: 'user' as const, turnId: 'later-turn' };
    await current.insertMessagesIfAbsent([later, assistant, user]);
    const initialTimeline = await current.getConversationTimelinePage('conversation-1', {
      limit: 50,
      maxBytes: 128 * 1024,
    });
    if (initialTimeline.reset) throw new Error('unexpected timeline reset');
    await expect(current.getMessageWindowAround('conversation-1', {
      expectedRevision: initialTimeline.revision,
      focus: { kind: 'message', messageId: 'seek-turn', turnId: 'seek-turn' },
      maxMessages: 2,
      maxBytes: 128 * 1024,
    })).resolves.toMatchObject({
      reset: false,
      revision: initialTimeline.revision,
      focus: { kind: 'message', messageId: 'seek-turn', turnId: 'seek-turn' },
      items: [expect.objectContaining({ messageId: 'seek-turn' }), expect.objectContaining({ messageId: 'seek-answer' })],
      hasMoreAfter: true,
    });

    const summary: ConversationEvent = {
      conversationId: 'conversation-1',
      eventId: 'seek-summary',
      kind: 'compaction',
      mode: 'summary',
      lamportClock: 10,
      originNodeId: 'compactor',
      originSequence: 1,
      timestamp: 10,
      boundary: {
        version: 2,
        coveredVersion: { phone: 2 },
        coveredMessageCountByOrigin: { phone: 2 },
        coveredUserTurnCountByOrigin: { phone: 1 },
        droppedMessageCount: 2,
        droppedTurnCount: 1,
      },
      summary: { turnId: 'summary-turn', content: 'compressed context' },
    };
    await current.insertEventsIfAbsent([summary]);
    await expect(current.getMessageWindowAround('conversation-1', {
      expectedRevision: initialTimeline.revision,
      focus: { kind: 'message', messageId: 'seek-turn', turnId: 'seek-turn' },
      maxMessages: 4,
      maxBytes: 128 * 1024,
    })).resolves.toEqual(expect.objectContaining({ reset: true, conversationId: 'conversation-1' }));

    const latestTimeline = await current.getConversationTimelinePage('conversation-1', {
      limit: 50,
      maxBytes: 128 * 1024,
    });
    if (latestTimeline.reset) throw new Error('unexpected timeline reset');
    const compaction = latestTimeline.items.find(entry => entry.kind === 'compaction');
    if (!compaction) throw new Error('missing compaction entry');
    await expect(current.getMessageWindowAround('conversation-1', {
      expectedRevision: latestTimeline.revision,
      focus: { kind: 'timeline-entry', entryId: compaction.entryId, cursor: compaction.cursor },
      maxMessages: 4,
      maxBytes: 128 * 1024,
    })).resolves.toMatchObject({
      reset: false,
      focus: {
        kind: 'compaction',
        entry: { entryId: 'seek-summary', summaryPreview: 'compressed context' },
      },
    });
  });

  it('coalesces committed remote invalidations without broadcasting message payloads', async () => {
    const current = storage();
    const updates: AgentConversationUpdate[] = [];
    const listener = jest.fn((update: AgentConversationUpdate) => {
      updates.push(update);
    });
    const unsubscribe = current.observeConversation('conversation-1', listener);
    await current.insertMessagesIfAbsent([
      { ...message('remote-user', 1), turnId: 'remote-user' },
      { ...message('remote-answer', 2), turnId: 'remote-user' },
    ]);
    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'invalidated',
      conversationId: 'conversation-1',
      previousRevision: '0',
      reason: 'append',
      appendedMessageCount: 2,
    }));

    const tombstone: ConversationEvent = {
      conversationId: 'conversation-1',
      eventId: 'remote-tombstone',
      kind: 'tombstone',
      lamportClock: 3,
      originNodeId: 'desktop',
      originSequence: 1,
      reason: 'user-delete',
      targetTurnId: 'remote-user',
      timestamp: 3,
    };
    await current.insertEventsIfAbsent([tombstone]);
    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ reason: 'tombstone' }));
    expect(updates.at(-1)).not.toHaveProperty('appendedMessageCount');
    await expect(readAllMessagesForTest(current)).resolves.toEqual([]);
    unsubscribe();
  });

  it('sums append invalidations committed in one microtask and keeps destructive updates exact', async () => {
    const current = storage();
    const updates: AgentConversationUpdate[] = [];
    const listener = jest.fn((update: AgentConversationUpdate) => {
      updates.push(update);
    });
    current.observeConversation('conversation-1', listener);

    const firstMutation = current.insertMessagesIfAbsent([
      { ...message('batch-user', 1), turnId: 'batch-user' },
      { ...message('batch-answer', 2), turnId: 'batch-user' },
      { ...message('batch-tool', 3), role: 'tool', turnId: 'batch-user' },
    ]);
    const secondMutation = current.insertMessagesIfAbsent([
      { ...message('next-user', 4), role: 'user', turnId: 'next-user' },
      { ...message('next-answer', 5), turnId: 'next-user' },
    ]);
    await Promise.all([firstMutation, secondMutation]);
    await Promise.resolve();

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenLastCalledWith({
      kind: 'invalidated',
      conversationId: 'conversation-1',
      previousRevision: '0',
      revision: '5',
      reason: 'append',
      appendedMessageCount: 5,
    });

    await current.deleteTurn('conversation-1', 'batch-user', 'phone');
    await Promise.resolve();
    expect(updates.at(-1)).toEqual({
      kind: 'invalidated',
      conversationId: 'conversation-1',
      previousRevision: '5',
      revision: '6',
      reason: 'tombstone',
    });
  });

  it('clears only the current agent chat store and remains usable without restarting', async () => {
    const current = storage();
    const listener = jest.fn();
    current.observeConversation('conversation-1', listener);
    await current.insertMessagesIfAbsent([
      message('clear-user', 1, 'remove me'),
      { ...message('clear-answer', 2, 'remove this too'), turnId: 'clear-user' },
    ]);
    await current.saveAttachment({
      contentHash: 'clear-hash',
      filename: 'clear.txt',
      mimeType: 'text/plain',
      size: 3,
    }, new Uint8Array([1, 2, 3]));
    const run: AgentRunRecord = {
      runId: 'clear-run',
      conversationId: 'conversation-1',
      definitionId: 'memeloop:general-assistant',
      turnId: 'clear-turn',
      requestPeerId: 'phone',
      requestId: 'clear-request',
      payloadDigest: 'c'.repeat(64),
      state: 'accepted',
      acceptedAt: 1,
      updatedAt: 1,
    };
    await current.createOrGet(run);
    await Promise.resolve();
    listener.mockClear();

    await current.clearAllAgentChatData();
    await Promise.resolve();

    await expect(readAllMessagesForTest(current)).resolves.toEqual([]);
    await expect(current.listConversationsPage({ limit: 20, maxBytes: 256 * 1024 })).resolves.toMatchObject({ items: [] });
    await expect(current.getAttachment('clear-hash')).resolves.toBeNull();
    await expect(current.get('clear-run')).resolves.toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenLastCalledWith({
      kind: 'invalidated',
      conversationId: 'conversation-1',
      previousRevision: '2',
      revision: '0',
      reason: 'reset',
    });

    await expect(current.appendLocalMessage({
      messageId: 'after-clear',
      turnId: 'after-clear',
      conversationId: 'conversation-1',
      originNodeId: 'phone',
      timestamp: 3,
      role: 'user',
      parts: [{ type: 'text' as const, text: 'fresh start' }],
      content: 'fresh start',
    })).resolves.toMatchObject({ lamportClock: 1, originSequence: 1 });
  });

  it.each(['completed'] as const)('persists idempotent agent runs and applies %s transitions with compare-and-set semantics', async terminal => {
    const current = storage();
    const accepted: AgentRunRecord = {
      runId: 'run-1',
      conversationId: 'conversation-1',
      definitionId: 'memeloop:general-assistant',
      turnId: 'turn-1',
      requestPeerId: 'desktop',
      requestId: 'request-1',
      payloadDigest: 'a'.repeat(64),
      state: 'accepted',
      acceptedAt: 1,
      updatedAt: 1,
    };
    await expect(current.createOrGet(accepted)).resolves.toEqual(accepted);
    await expect(storage().createOrGet({ ...accepted, runId: 'ignored-duplicate' })).resolves.toEqual(accepted);
    await expect(current.createOrGet({ ...accepted, runId: 'conflict', payloadDigest: 'b'.repeat(64) }))
      .rejects.toThrow();

    const running: AgentRunRecord = { ...accepted, state: 'running', startedAt: 2, updatedAt: 2 };
    const lease = await current.claimExecution(accepted.runId, 'executor', Date.now(), 60_000);
    const queued: AgentRunRecord = { ...accepted, state: 'queued' };
    await expect(current.transition(accepted.runId, ['accepted'], queued, { executionLease: lease })).resolves.toBe(true);
    await expect(current.transition(accepted.runId, ['queued'], running, { executionLease: lease })).resolves.toBe(true);
    await expect(current.transition(accepted.runId, ['accepted'], { ...running, updatedAt: 3 })).resolves.toBe(false);
    await expect(storage().get(accepted.runId)).resolves.toEqual(running);
    await expect(current.getByTurn('conversation-1', 'turn-1', 'desktop')).resolves.toEqual(running);
    await expect(current.listActive()).resolves.toEqual([running]);

    const completed: AgentRunRecord = { ...running, state: terminal, finishedAt: 3, updatedAt: 3 };
    await expect(current.transition(accepted.runId, ['running'], completed, { executionLease: lease })).resolves.toBe(true);
    await current.prune({ finishedBefore: 4, maxRecords: 100 });
    await expect(current.get(accepted.runId)).resolves.toBeUndefined();
  });

  it('commits retry run ownership and the event pair in one physical transaction', async () => {
    const current = storage();
    const source: ChatMessage = {
      ...message('atomic-source', 1, 'durable structured prompt'),
      attachments: [{ contentHash: `sha256:${'f'.repeat(64)}`, filename: 'plan.md', mimeType: 'text/markdown', size: 12 }],
      contentType: 'text/markdown',
      metadata: { workspace: 'game', nested: { retained: true } },
      parts: [{ type: 'text', text: 'durable structured prompt' }],
    };
    await current.insertMessagesIfAbsent([source]);
    const candidate = {
      runId: 'atomic-run',
      conversationId: source.conversationId,
      definitionId: 'memeloop:general-assistant',
      turnId: 'atomic-replacement',
      requestPeerId: 'phone',
      requestId: 'atomic-request',
      payloadDigest: 'a'.repeat(64),
      retrySourceTurnId: source.turnId,
      state: 'accepted' as const,
      acceptedAt: 100,
      updatedAt: 100,
    };
    const replacementPayload = {
      attachments: source.attachments,
      content: source.content,
      contentType: source.contentType,
      messageId: candidate.turnId,
      metadata: source.metadata,
      parts: source.parts,
      role: 'user' as const,
      turnId: candidate.turnId,
    };

    const result = await current.retryTurnAtomic({
      mode: 'fresh',
      candidateRun: candidate,
      sourceTurnId: source.turnId,
      expectedSourceMessage: source,
      replacementPayload,
      originNodeId: 'phone',
    });

    expect(result).toMatchObject({
      created: true,
      run: candidate,
      tombstone: {
        eventId: `tombstone:retry:${candidate.runId}`,
        targetTurnId: source.turnId,
      },
      userEvent: { eventId: candidate.turnId, message: replacementPayload },
    });
    await expect(current.getByRequest(candidate.requestPeerId, candidate.requestId)).resolves.toEqual(candidate);
    await expect(current.getMessageById(source.conversationId, source.messageId)).resolves.toBeNull();
    await expect(current.getMessageById(source.conversationId, candidate.turnId)).resolves.toMatchObject({
      ...replacementPayload,
      conversationId: source.conversationId,
      originNodeId: 'phone',
      timestamp: candidate.acceptedAt + 1,
    });
  });

  it('fences stale execution owners after lease expiry and permits control-plane cancellation', async () => {
    const current = storage();
    const accepted: AgentRunRecord = {
      runId: 'leased-run',
      conversationId: 'conversation-1',
      definitionId: 'memeloop:general-assistant',
      turnId: 'leased-turn',
      requestPeerId: 'phone',
      requestId: 'leased-request',
      payloadDigest: 'a'.repeat(64),
      state: 'accepted',
      acceptedAt: Date.now(),
      updatedAt: Date.now(),
    };
    await current.createOrGet(accepted);
    const old = (await current.claimExecution(accepted.runId, 'old-owner', Date.now() - 100, 10))!;
    const lease = (await storage().claimExecution(accepted.runId, 'new-owner', Date.now(), 60_000))!;
    expect(lease.fencingEpoch).toBe(old.fencingEpoch + 1);
    expect(await current.renewExecution(old, Date.now(), 60_000)).toBeUndefined();
    await current.releaseExecution(old);
    const queued = { ...accepted, state: 'queued' as const };
    expect(await current.transition(accepted.runId, ['accepted'], queued, { executionLease: old })).toBe(false);
    expect(await current.transition(accepted.runId, ['accepted'], queued, { executionLease: lease })).toBe(true);
    expect(await current.claimExecution(accepted.runId, 'third-owner', Date.now(), 60_000)).toBeUndefined();
    expect(await current.transition(accepted.runId, ['queued'], { ...queued, state: 'cancelled', finishedAt: Date.now() })).toBe(true);
    expect(await current.renewExecution(lease, Date.now(), 60_000)).toBeUndefined();
  });

  it('passes the shared atomic retry store conformance contract', async () => {
    const current = storage();
    const source = message('atomic-conformance-source', 1, 'conformance retry');
    await current.insertMessagesIfAbsent([source]);
    const candidate = {
      runId: 'atomic-conformance-run',
      conversationId: source.conversationId,
      definitionId: 'memeloop:general-assistant',
      turnId: 'atomic-conformance-replacement',
      requestPeerId: 'phone',
      requestId: 'atomic-conformance-request',
      payloadDigest: '9'.repeat(64),
      retrySourceTurnId: source.turnId,
      state: 'accepted' as const,
      acceptedAt: 150,
      updatedAt: 150,
    };
    await expect(assertAtomicAgentRetryStoreConformance(current, {
      mode: 'fresh',
      candidateRun: candidate,
      sourceTurnId: source.turnId,
      expectedSourceMessage: source,
      replacementPayload: {
        content: source.content,
        messageId: candidate.turnId,
        role: 'user',
        turnId: candidate.turnId,
        parts: source.parts,
      },
      originNodeId: 'phone',
    })).resolves.toMatchObject({ created: true, run: candidate });
  });

  it('coalesces concurrent atomic retries and replays the exact durable pair', async () => {
    const current = storage();
    const source = message('concurrent-source', 1, 'retry once');
    await current.insertMessagesIfAbsent([source]);
    const candidate = {
      runId: 'concurrent-run',
      conversationId: source.conversationId,
      definitionId: 'memeloop:general-assistant',
      turnId: 'concurrent-replacement',
      requestPeerId: 'phone',
      requestId: 'concurrent-request',
      pendingSend: { message: source.content, order: 1, modelConfig: { ownerPeerId: 'desktop', providerId: 'shared-account', modelId: 'selected' } },
      payloadDigest: 'b'.repeat(64),
      retrySourceTurnId: source.turnId,
      state: 'accepted' as const,
      acceptedAt: 200,
      updatedAt: 200,
    };
    const replacementPayload = {
      content: source.content,
      messageId: candidate.turnId,
      role: 'user' as const,
      turnId: candidate.turnId,
      parts: source.parts,
    };
    const fresh = {
      mode: 'fresh' as const,
      candidateRun: candidate,
      sourceTurnId: source.turnId,
      expectedSourceMessage: source,
      replacementPayload,
      originNodeId: 'phone',
    };

    const concurrent = await Promise.all([
      current.retryTurnAtomic(fresh),
      current.retryTurnAtomic(fresh),
      current.retryTurnAtomic(fresh),
    ]);
    expect(concurrent.filter(item => item.created)).toHaveLength(1);
    expect(new Set(concurrent.map(item => item.run.runId))).toEqual(new Set([candidate.runId]));
    const replay = await current.retryTurnAtomic({
      mode: 'replay',
      candidateRun: { ...candidate, runId: 'ignored-replay-run', acceptedAt: 999, updatedAt: 999 },
      sourceTurnId: source.turnId,
      replacementPayload,
      originNodeId: 'phone',
    });
    expect(replay).toMatchObject({
      created: false,
      run: { runId: candidate.runId, pendingSend: candidate.pendingSend },
      tombstone: { eventId: `tombstone:retry:${candidate.runId}` },
      userEvent: { eventId: candidate.turnId },
    });
    const events = await current.getConversationEventPage(source.conversationId, {
      direction: 'forward',
      limit: 10,
    });
    expect(events.items).toHaveLength(3);
  });

  it('rejects atomic retry request and source drift without partial writes', async () => {
    const current = storage();
    const source = message('drift-source', 1, 'original');
    await current.insertMessagesIfAbsent([source]);
    const candidate = {
      runId: 'drift-run',
      conversationId: source.conversationId,
      definitionId: 'memeloop:general-assistant',
      turnId: 'drift-replacement',
      requestPeerId: 'phone',
      requestId: 'drift-request',
      payloadDigest: 'c'.repeat(64),
      retrySourceTurnId: source.turnId,
      state: 'accepted' as const,
      acceptedAt: 300,
      updatedAt: 300,
    };
    const replacementPayload = {
      content: source.content,
      messageId: candidate.turnId,
      role: 'user' as const,
      turnId: candidate.turnId,
      parts: source.parts,
    };
    await expect(current.retryTurnAtomic({
      mode: 'fresh',
      candidateRun: candidate,
      sourceTurnId: source.turnId,
      expectedSourceMessage: { ...source, content: 'stale caller snapshot' },
      replacementPayload,
      originNodeId: 'phone',
    })).rejects.toThrow('atomic_agent_retry_source_drift');
    await expect(current.getByRequest(candidate.requestPeerId, candidate.requestId)).resolves.toBeUndefined();
    await expect(current.getMessageById(source.conversationId, source.messageId)).resolves.toEqual(source);

    await current.retryTurnAtomic({
      mode: 'fresh',
      candidateRun: candidate,
      sourceTurnId: source.turnId,
      expectedSourceMessage: source,
      replacementPayload,
      originNodeId: 'phone',
    });
    await expect(current.retryTurnAtomic({
      mode: 'replay',
      candidateRun: { ...candidate, runId: 'drift-run-2', payloadDigest: 'd'.repeat(64) },
      sourceTurnId: source.turnId,
      replacementPayload,
      originNodeId: 'phone',
    })).rejects.toThrow();
    await expect(current.retryTurnAtomic({
      mode: 'replay',
      candidateRun: { ...candidate, requestId: 'missing-replay-request', runId: 'missing-replay-run' },
      sourceTurnId: source.turnId,
      replacementPayload,
      originNodeId: 'phone',
    })).rejects.toThrow('atomic_agent_retry_replay_not_found');
  });

  it('rolls back run, tombstone, replacement and causal counters when retry append fails', async () => {
    let retryEventInsertions = 0;
    let retryArmed = false;
    database = createTestDatabase(source => {
      if (!retryArmed || !source.includes('INSERT OR IGNORE INTO conversation_events')) return;
      retryEventInsertions += 1;
      if (retryEventInsertions === 2) throw new Error('simulated replacement insert failure');
    });
    const current = storage();
    const source = message('rollback-source', 1, 'rollback me');
    await current.insertMessagesIfAbsent([source]);
    retryArmed = true;
    const candidate = {
      runId: 'rollback-run',
      conversationId: source.conversationId,
      definitionId: 'memeloop:general-assistant',
      turnId: 'rollback-replacement',
      requestPeerId: 'phone',
      requestId: 'rollback-request',
      payloadDigest: 'e'.repeat(64),
      retrySourceTurnId: source.turnId,
      state: 'accepted' as const,
      acceptedAt: 400,
      updatedAt: 400,
    };
    await expect(current.retryTurnAtomic({
      mode: 'fresh',
      candidateRun: candidate,
      sourceTurnId: source.turnId,
      expectedSourceMessage: source,
      replacementPayload: {
        content: source.content,
        messageId: candidate.turnId,
        role: 'user',
        turnId: candidate.turnId,
        parts: source.parts,
      },
      originNodeId: 'phone',
    })).rejects.toThrow('simulated replacement insert failure');
    retryArmed = false;

    await expect(current.getByRequest(candidate.requestPeerId, candidate.requestId)).resolves.toBeUndefined();
    await expect(current.getConversationEventById(
      source.conversationId,
      `tombstone:retry:${candidate.runId}`,
    )).resolves.toBeUndefined();
    await expect(current.getConversationEventById(source.conversationId, candidate.turnId)).resolves.toBeUndefined();
    await expect(current.getMessageById(source.conversationId, source.messageId)).resolves.toEqual(source);
    await expect(current.appendLocalMessage({
      messageId: 'after-rollback',
      turnId: 'after-rollback',
      conversationId: source.conversationId,
      originNodeId: 'phone',
      timestamp: 401,
      role: 'user',
      parts: [{ type: 'text' as const, text: 'causal counters recovered' }],
      content: 'causal counters recovered',
    })).resolves.toMatchObject({ lamportClock: 2, originSequence: 2 });
  });

  it('passes the MemeLoop storage conformance suite', async () => {
    const report = await runStorageConformance(storage(), { conversationId: 'mobile-storage-conformance' });
    expect(report.failures).toEqual([]);
    expect(report.passed).toBe(report.checks);
  });

  it('persists editing drafts through reopen, rejects stale CAS and fences discarded drafts', async () => {
    const current = storage();
    await current.appendMessage(message('edit-source', 1, 'complete source'));
    const source = await current.loadConversationEditSource('conversation-1', 'edit-source');
    expect(source.text).toBe('complete source');
    expect(source.draft).toBeNull();
    await expect(current.saveConversationEditDraft({
      conversationId: 'conversation-1',
      messageId: 'edit-source',
      text: 'saved locally',
      expectedRevision: 0,
    })).resolves.toBe(1);
    const reopened = storage();
    expect((await reopened.loadConversationEditSource('conversation-1', 'edit-source')).draft).toEqual({ text: 'saved locally', revision: 1 });
    await expect(reopened.saveConversationEditDraft({
      conversationId: 'conversation-1',
      messageId: 'edit-source',
      text: 'stale write',
      expectedRevision: 0,
    })).rejects.toThrow('conversation_draft_conflict');
    await expect(reopened.saveConversationEditDraft({
      conversationId: 'conversation-1',
      messageId: 'edit-source',
      text: null,
      expectedRevision: 1,
    })).resolves.toBe(2);
    await expect(current.saveConversationEditDraft({
      conversationId: 'conversation-1',
      messageId: 'edit-source',
      text: 'delayed write',
      expectedRevision: 1,
    })).rejects.toThrow('conversation_draft_conflict');
    expect((await storage().loadConversationEditSource('conversation-1', 'edit-source')).draft).toEqual({ text: null, revision: 2 });
  });

  it('recovers the edited draft after closing and reopening the physical SQLite database', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'mobile-edit-draft-'));
    const filename = join(directory, 'chat.db');
    let connection: Database.Database | undefined;
    const open = () =>
      Promise.resolve(createTestDatabase(undefined, undefined, value => {
        connection = value;
      }, filename));
    try {
      const first = new MobileAgentStorage(open);
      await first.appendMessage(message('physical-source', 1, 'canonical source'));
      await first.saveConversationEditDraft({ conversationId: 'conversation-1', messageId: 'physical-source', text: 'durable draft', expectedRevision: 0 });
      connection!.close();
      const reopened = new MobileAgentStorage(open);
      expect((await reopened.loadConversationEditSource('conversation-1', 'physical-source')).draft).toEqual({ text: 'durable draft', revision: 1 });
    } finally {
      if (connection?.open) connection.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('forks canonical prefix once, stages the replacement and discovers branches after event replication', async () => {
    const current = storage();
    const source = { ...message('edited-user', 3, 'original'), role: 'user' as const };
    await current.insertMessagesIfAbsent([message('first-user', 1), message('first-answer', 2), source, message('old-answer', 4)]);
    const loaded = await current.loadConversationEditSource('conversation-1', source.messageId);
    const input = {
      conversationId: 'conversation-1',
      messageId: source.messageId,
      sourceRevision: loaded.sourceRevision,
      requestId: 'fork-request',
      targetConversationId: 'branch',
      replacementMessageId: 'edited-variant',
      text: 'replacement',
    };
    await expect(current.forkConversation(input, 'phone')).resolves.toBe('branch');
    await expect(current.forkConversation(input, 'phone')).resolves.toBe('branch');
    await expect(current.forkConversation({ ...input, text: 'conflicting retry' }, 'phone')).rejects.toThrow('conversation_fork_request_conflict');
    const prefix = await readAllMessagesForTest(current, 'branch');
    expect(prefix.map(item => item.content)).toEqual(['first-user', 'first-answer']);
    expect(await current.getMessageById('branch', input.replacementMessageId)).toBeNull();
    const pending = (await storage().getPendingConversationBranchReplacement(input.targetConversationId))!;
    expect(pending).toMatchObject({
      messageId: input.replacementMessageId,
      turnId: input.replacementMessageId,
      content: input.text,
      metadata: {
        memeloopBranch: { rootConversationId: 'conversation-1', rootMessageId: source.messageId, variantConversationId: 'branch', variantMessageId: input.replacementMessageId },
      },
    });
    // Simulate the existing run acceptance append, which alone owns this root.
    await current.appendLocalMessage({
      ...pending,
      content: input.text,
      messageId: input.replacementMessageId,
      turnId: input.replacementMessageId,
      role: 'user',
      parts: pending.parts ?? [],
      conversationId: 'branch',
      originNodeId: 'phone',
      timestamp: 10,
    });
    expect((await readAllMessagesForTest(current)).map(item => item.content)).toEqual(['first-user', 'first-answer', 'original', 'old-answer']);
    const branches = await current.getConversationBranches('branch', [input.replacementMessageId]);
    expect(branches[0].selected).toBe(1);
    expect(branches[0].alternatives).toEqual([
      { conversationId: 'conversation-1', messageId: source.messageId },
      { conversationId: 'branch', messageId: input.replacementMessageId },
    ]);
    const peer = new MobileAgentStorage(() => Promise.resolve(createTestDatabase()));
    for (const conversationId of ['conversation-1', 'branch']) {
      const page = await current.getConversationEventPage(conversationId, { limit: 100 });
      await peer.insertEventsIfAbsent(page.items);
    }
    expect(await peer.getConversationBranches('branch', [input.replacementMessageId])).toEqual(branches);
    expect((await peer.loadConversationEditSource('conversation-1', source.messageId)).draft).toBeNull();
  });

  it('rolls back a failed fork and rejects changed source revisions', async () => {
    const current = storage();
    await current.appendMessage(message('source', 1));
    const input = {
      conversationId: 'conversation-1',
      messageId: 'source',
      sourceRevision: 'outdated',
      requestId: 'fork-failed',
      targetConversationId: 'failed-branch',
      replacementMessageId: 'variant',
      text: 'edit',
    };
    await expect(current.forkConversation(input, 'phone')).rejects.toThrow('conversation_edit_source_changed');
    expect(await current.getConversationMeta('failed-branch')).toBeNull();
    await expect(current.getPendingConversationBranchReplacement(input.targetConversationId)).resolves.toBeNull();
  });
});

import { readParticipantAvatar, storeParticipantAvatar } from '../../../pages/AgentChat/participantAvatar';
it('synchronizes avatar references and hydrates late blobs without writing wiki data', async () => {
  const files = new InMemoryAttachmentFiles();
  const localDatabase = createTestDatabase();
  const local = new MobileAgentStorage(() => Promise.resolve(localDatabase), undefined, files);
  const remoteFiles = new InMemoryAttachmentFiles();
  const remoteDatabase = createTestDatabase();
  const remote = new MobileAgentStorage(() => Promise.resolve(remoteDatabase), undefined, remoteFiles);
  await local.insertMessagesIfAbsent([message('avatar-root', 1)]);
  const bytes = new Uint8Array([137, 80, 78, 71]);
  await storeParticipantAvatar(local, 'conversation-1', 'phone', {
    kind: 'source',
    filename: 'avatar.png',
    mimeType: 'image/png',
    totalBytes: bytes.length,
    readChunk: (offset, size) => Promise.resolve(bytes.slice(offset, offset + size)),
  }, new AbortController().signal);
  const metadata = (await local.getConversationMeta('conversation-1'))!;
  expect(metadata.avatar?.contentHash).toMatch(/^sha256:/u);
  expect(await readParticipantAvatar(local, metadata)).toEqual(expect.stringContaining('memory://objects/'));
  await local.insertMessagesIfAbsent([message('after-avatar', 3)]);
  expect((await local.getConversationMeta('conversation-1'))?.avatar).toEqual(metadata.avatar);
  const page = await local.getConversationEventPage('conversation-1', { direction: 'forward', limit: 100 });
  await remote.insertEventsIfAbsent(page.items);
  const received = (await remote.getConversationMeta('conversation-1'))!;
  expect(await readParticipantAvatar(remote, received)).toBeUndefined();
  expect(await remote.conversationReferencesAttachment('conversation-1', metadata.avatar!.contentHash)).toBe(true);
  const arrivals: string[] = [];
  const release = remote.observeAttachmentArrival(hash => arrivals.push(hash));
  const avatar = metadata.avatar;
  if (!avatar) throw new Error('The uploaded avatar is missing from conversation metadata');
  await remote.stageAttachmentChunk(avatar, 0, bytes);
  await remote.commitStagedAttachment(avatar.contentHash);
  expect(arrivals).toEqual([avatar.contentHash]);
  expect(await readParticipantAvatar(remote, received)).toEqual(expect.stringContaining('memory://objects/'));
  await remote.appendLocalEvent({
    kind: 'metadataPatch',
    conversationId: 'conversation-1',
    eventId: 'clear-avatar',
    originNodeId: 'remote',
    timestamp: 10,
    patch: { avatar: null },
  });
  expect(await readParticipantAvatar(remote, (await remote.getConversationMeta('conversation-1'))!)).toBeUndefined();
  release();
});

it('reads final turn conclusions outside the selected Mobile timeline page', async () => {
  const database = createTestDatabase();
  const current = new MobileAgentStorage(() => Promise.resolve(database));
  const messages: ChatMessage[] = Array.from(
    { length: 6 },
    (_, index) => ({
      ...message(`conclusion-${index}`, index + 1, index === 5 ? '最终答复' : 'private tool payload'),
      turnId: 'conclusion-0',
      role: index === 0 ? 'user' : 'assistant',
      ...(index > 0 && index < 5 ? { parts: [{ type: 'tool-call' as const, toolCallId: `call-${index}`, toolName: 'secret', arguments: {} }] } : {}),
    }),
  );
  await current.insertMessagesIfAbsent(messages);
  const first = await current.getConversationTimelinePage('conversation-1', { limit: 2, maxBytes: 65536, aroundEntryIndex: 0 });
  if (first.reset) throw new Error('unexpected reset');
  expect(first.items).toHaveLength(2);
  expect(first.items.every(entry => entry.kind === 'message' && entry.turnConclusionPreview === '最终答复')).toBe(true);
  expect(first.items.some(entry => entry.entryId === 'conclusion-5')).toBe(false);
  await current.insertMessagesIfAbsent([{ ...message('conclusion-6', 7), turnId: 'conclusion-0', role: 'tool' }]);
  const pending = await current.getConversationTimelinePage('conversation-1', { limit: 2, maxBytes: 65536, aroundEntryIndex: 0 });
  if (pending.reset) throw new Error('unexpected reset');
  expect(pending.items.every(entry => entry.kind === 'message' && entry.turnConclusionPreview === '')).toBe(true);
});

it('converges on the execution host despite out-of-order metadata, sync relays and message reprojection', async () => {
  const local = new MobileAgentStorage(() => Promise.resolve(createTestDatabase()));
  const remote = new MobileAgentStorage(() => Promise.resolve(createTestDatabase()));
  const first = await local.appendLocalEvent({
    kind: 'metadataPatch',
    eventId: 'host-1',
    conversationId: 'conversation-1',
    originNodeId: 'phone',
    timestamp: 1,
    patch: { executionPeerId: 'old-host' },
  });
  const second = await local.appendLocalEvent({
    kind: 'metadataPatch',
    eventId: 'host-2',
    conversationId: 'conversation-1',
    originNodeId: 'phone',
    timestamp: 2,
    patch: { executionPeerId: 'desktop' },
  });
  await remote.insertEventsIfAbsent([second]);
  await remote.insertEventsIfAbsent([first]);
  await remote.appendLocalEvent({
    kind: 'metadataPatch',
    eventId: 'title',
    conversationId: 'conversation-1',
    originNodeId: 'relay',
    timestamp: 3,
    patch: { title: 'Updated' },
  });
  await remote.insertMessagesIfAbsent([message('tail', 5)]);
  await remote.insertMessagesIfAbsent([message('earlier', 4)]);
  expect(await remote.getConversationMeta('conversation-1')).toMatchObject({ title: 'Updated', executionPeerId: 'desktop' });
});

describe('conversation resources', () => {
  const conversationId = 'conversation-1';
  const draft = { kind: 'metadataPatch' as const, timestamp: 1, originNodeId: 'desktop', conversationId };
  const folder = { nodeId: 'desktop', path: 'D:/Project' };
  const wiki = { nodeId: 'other', workspaceId: 'notes' };
  const resources = [{ type: 'folder' as const, ...folder }, { type: 'wiki' as const, ...wiki, name: 'Notes' }];
  const defaults = { folder, wiki, resources };
  const clear = { folder: null, wiki: null, resources: [] };
  const create = () => new MobileAgentStorage(() => Promise.resolve(createTestDatabase()));

  it('relays each host reference and explicit resets independently of late pages and message reprojection', async () => {
    const source = create();
    const relay = create();
    const target = create();
    const page = async (store: MobileAgentStorage) =>
      (await mainConversationSyncStorage(store).getConversationEventPage(conversationId, { direction: 'forward', limit: 50 })).items;
    await source.appendLocalEvent({
      ...draft,
      eventId: 'initial',
      patch: { ...defaults, isUserInitiated: true, resources: [{ ...resources[0], name: 'old' }, ...resources] },
    });
    await mainConversationSyncStorage(relay).insertEventsIfAbsent(await page(source));
    expect(await relay.getConversationMeta(conversationId)).toMatchObject(defaults);
    await relay.appendLocalEvent({ ...draft, originNodeId: 'phone', eventId: 'unbind', patch: { folder: null, resources: [] } });
    await relay.appendLocalEvent({ ...draft, originNodeId: 'phone', eventId: 'unselect', patch: { wiki: null } });
    const events = await page(relay);
    const destination = mainConversationSyncStorage(target);
    await destination.insertEventsIfAbsent(events.filter(event => event.eventId === 'unbind'));
    await destination.insertEventsIfAbsent(events.filter(event => event.eventId === 'initial'));
    expect(await target.getConversationMeta(conversationId)).toMatchObject({ folder: null, wiki, resources: [] });
    await destination.insertEventsIfAbsent(events);
    await target.insertMessagesIfAbsent([message('tail', 6)]);
    await target.insertMessagesIfAbsent([message('earlier', 5)]);
    const meta = (await target.getConversationMeta(conversationId))!;
    expect(meta).toMatchObject(clear);
    await target.upsertConversationMetadata({ ...meta, ...defaults, originClock: 999 });
    expect(await target.getConversationMeta(conversationId)).toMatchObject(clear);
    const list = await target.listConversationsPage({ limit: 10, maxBytes: 100_000 });
    expect(list).toMatchObject({ items: [clear] });
  });

  it('breaks Lamport ties by node and event ID, not arrival order, sequence or timestamp', async () => {
    const high = { ...draft, eventId: 'z', originNodeId: 'z', originSequence: 1, lamportClock: 3, patch: { wiki: null } };
    const lower = { ...high, eventId: 'a', originSequence: 2, timestamp: 900, patch: { folder: null, wiki } };
    const first = { ...high, eventId: 'start', originNodeId: 'a', timestamp: 1000, patch: defaults };
    for (const events of [[high, lower, first], [first, lower, high]]) {
      const store = create();
      await store.insertEventsIfAbsent(events);
      expect(await store.getConversationMeta(conversationId)).toMatchObject({ folder: null, wiki: null, resources });
    }
  });

  it('uses snapshots only as fallbacks and rejects invalid resource lists atomically', async () => {
    const store = create();
    await store.appendMessage(message('root', 1));
    const base = (await store.getConversationMeta(conversationId))!;
    const renamed = { ...resources[0], name: 'Project' };
    await store.upsertConversationMetadata({ ...base, ...defaults, resources: [...resources, renamed] });
    await store.upsertConversationMetadata({ ...base, wiki: null });
    expect(await store.getConversationMeta(conversationId)).toMatchObject({ folder, wiki: null, resources: [renamed, resources[1]] });
    await expect(store.upsertConversationMetadata({ ...base, ...clear, resources: [{ ...renamed, nodeId: '' }] })).rejects.toThrow();
    await store.appendLocalEvent({ ...draft, eventId: 'override', patch: { wiki } });
    await store.upsertConversationMetadata({ ...base, ...clear });
    expect(await store.getConversationMeta(conversationId)).toMatchObject({ ...clear, wiki });
  });

  it.each([defaults, clear])('forks a durable independent resource patch: %j', async patch => {
    const store = create();
    await store.appendMessage(message('source', 1));
    await store.appendLocalEvent({ ...draft, eventId: 'choice', patch });
    const { sourceRevision } = await store.loadConversationEditSource(conversationId, 'source');
    await store.forkConversation({
      conversationId,
      messageId: 'source',
      sourceRevision,
      requestId: 'branch-request',
      targetConversationId: 'branch',
      replacementMessageId: 'edited',
      text: 'replacement',
    }, 'phone');
    await store.appendLocalEvent({ ...draft, eventId: 'later', patch: { wiki: { ...wiki, workspaceId: 'new' } } });
    expect(await store.getConversationMeta('branch')).toMatchObject(patch);
    const branch = await store.getConversationEventPage('branch', { direction: 'forward', limit: 10 });
    expect(branch.items[0]).toMatchObject({ kind: 'metadataPatch', patch });
  });

  it('updates resources alongside protected names without appending duplicate events', async () => {
    const store = create();
    await store.appendLocalEvent({ ...draft, eventId: 'manual', patch: { title: 'Manual' } });
    const change = () => store.updateConversationFromTool(conversationId, 'desktop', { ...defaults, title: 'Generated' });
    expect(await change()).toMatchObject({ updated: defaults, protectedFields: ['title'] });
    expect(await change()).toEqual({ updated: {}, protectedFields: ['title'] });
    expect((await store.getConversationEventPage(conversationId, { direction: 'forward', limit: 10 })).items).toHaveLength(2);
    await store.updateConversationFromTool(conversationId, 'desktop', clear);
    expect(await store.getConversationMeta(conversationId)).toMatchObject({ ...clear, title: 'Manual' });
  });
});

it('relays main conversation tool choices independently of local settings and clears them even when old pages arrive late', async () => {
  const source = new MobileAgentStorage(() => Promise.resolve(createTestDatabase()));
  const relay = new MobileAgentStorage(() => Promise.resolve(createTestDatabase()));
  const target = new MobileAgentStorage(() => Promise.resolve(createTestDatabase()));
  const conversationId = 'conversation-1';
  const draft = { conversationId, originNodeId: 'desktop', timestamp: 1, kind: 'metadataPatch' as const };
  await source.appendLocalEvent({
    ...draft,
    eventId: 'initial',
    patch: { isUserInitiated: true, title: 'Main', instanceDelta: { workflowInputs: { private: 'local' } } },
  });
  await source.appendLocalEvent({ ...draft, eventId: 'disable', patch: { disabledTools: ['conversation-get', 'conversation-update'] } });
  const page = async (storage: MobileAgentStorage) =>
    (await mainConversationSyncStorage(storage).getConversationEventPage(conversationId, { direction: 'forward', limit: 50 })).items;
  const first = await page(source);
  expect(first[0]).toMatchObject({ patch: { title: 'Main' } });
  expect(first[0]).not.toHaveProperty('patch.instanceDelta');
  await mainConversationSyncStorage(relay).insertEventsIfAbsent(first);
  expect((await relay.getConversationMeta(conversationId))?.disabledTools).toEqual(['conversation-get', 'conversation-update']);
  await expect(relay.updateConversationFromTool(conversationId, 'phone', { shortName: 'Blocked' })).rejects.toThrow('conversation-update is disabled');
  await relay.appendLocalEvent({ ...draft, eventId: 'clear', originNodeId: 'phone', patch: { disabledTools: [] } });
  await relay.appendLocalEvent({ ...draft, eventId: 'rename', originNodeId: 'phone', patch: { title: 'Manual' } });
  const forwarded = await page(relay);
  expect(forwarded.map(event => event.eventId)).toContain('disable');
  const destination = mainConversationSyncStorage(target);
  await destination.insertEventsIfAbsent(forwarded.filter(event => event.eventId !== 'disable'));
  await destination.insertEventsIfAbsent(forwarded.filter(event => event.eventId === 'disable'));
  await target.appendLocalEvent({
    ...draft,
    originNodeId: 'local',
    eventId: 'model',
    patch: { instanceDelta: { toolPolicy: { disabledTools: ['conversation-update'] } } },
  });
  await target.insertMessagesIfAbsent([message('tail', 6)]);
  await target.insertMessagesIfAbsent([message('earlier', 5)]);
  expect(await target.getConversationMeta(conversationId)).toMatchObject({ disabledTools: [], title: 'Manual' });
  await expect(target.updateConversationFromTool(conversationId, 'local', { shortName: 'Still blocked' })).rejects.toThrow('conversation-update is disabled');
  await target.appendLocalEvent({
    ...draft,
    originNodeId: 'local',
    eventId: 'clear-local-policy',
    patch: { instanceDelta: { toolPolicy: { disabledTools: [] } } },
  });
  await expect(target.updateConversationFromTool(conversationId, 'local', { shortName: 'Allowed' })).resolves.toMatchObject({ updated: { shortName: 'Allowed' } });
  expect(await target.getConversationMeta(conversationId)).toMatchObject({ title: 'Manual', shortName: 'Allowed' });
});

it('preserves independent short names through message projection and event sync', async () => {
  const local = new MobileAgentStorage(() => Promise.resolve(createTestDatabase()));
  const remote = new MobileAgentStorage(() => Promise.resolve(createTestDatabase()));
  await local.appendLocalEvent({
    kind: 'metadataPatch',
    eventId: 'metadata:short-name',
    conversationId: 'conversation-1',
    originNodeId: 'local',
    timestamp: 1,
    patch: { title: 'Descriptive conversation title', shortName: 'Astra', definitionId: 'definition' },
  });
  await local.insertMessagesIfAbsent([message('after-identity', 3)]);
  await local.insertMessagesIfAbsent([message('before-identity', 2)]);
  expect(await local.getConversationMeta('conversation-1')).toMatchObject({ title: 'Descriptive conversation title', shortName: 'Astra' });
  const page = await local.getConversationEventPage('conversation-1', { direction: 'forward', limit: 100 });
  await remote.insertEventsIfAbsent(page.items);
  expect(await remote.getConversationMeta('conversation-1')).toMatchObject({ title: 'Descriptive conversation title', shortName: 'Astra' });
});

it('reads legacy collapsed tool rows as metadata before crossing the native SQLite bridge', async () => {
  const database = createTestDatabase();
  const current = new MobileAgentStorage(() => Promise.resolve(database));
  const body = 'private-result-'.repeat(2000);
  await current.insertMessagesIfAbsent([{
    ...message('legacy-tool', 1, body),
    role: 'tool',
    parts: [{ type: 'tool-result', toolName: 'inspect', toolCallId: 'call', result: body, parameters: { privateInput: 'secret' } }],
  }]);
  await database.runAsync(
    "UPDATE messages SET displayJson = json_set(displayJson, '$.content', ?, '$.metadata.toolActivity[0].input', ?), displayBytes = 32000 WHERE messageId = ?",
    [body, '{"privateInput":"secret"}', 'legacy-tool'],
  );
  const query = jest.spyOn(database, 'getAllAsync');
  const page = await current.getMessagePage('conversation-1', { limit: 50, maxBytes: 256 * 1024 });
  if (page.reset) throw new Error('unexpected reset');
  expect(page.items[0].content).toBe('');
  expect(JSON.stringify(page)).not.toContain('private-result');
  expect(JSON.stringify(page)).not.toContain('privateInput');
  const responses = await Promise.all(query.mock.results.map(result => result.value as Promise<Array<{ messageJson?: string }>>));
  const projections = responses.flat().flatMap(row => row.messageJson ? [row.messageJson] : []);
  expect(projections.length).toBeGreaterThan(0);
  expect(projections.reduce((sum, value) => sum + Buffer.byteLength(value), 0)).toBeLessThan(2048);
  query.mockRestore();
});

it('loads the 24th batch tool input from its own persisted result and original call', async () => {
  const database = createTestDatabase();
  const current = new MobileAgentStorage(() => Promise.resolve(database));
  const calls = Array.from(
    { length: 24 },
    (_, index) => ({ type: 'tool-call' as const, toolName: 'inspect', toolCallId: `batch-call-${index + 1}`, arguments: { query: `argument-${index + 1}` } }),
  );
  await current.insertMessagesIfAbsent([
    { ...message('batch', 1, ''), role: 'assistant', parts: calls },
    ...calls.map((call, index): ChatMessage => ({
      ...message(`batch-result-${index + 1}`, index + 2, `output-${index + 1}`),
      turnId: 'batch',
      role: 'tool',
      parts: [{ type: 'tool-result', toolCallId: call.toolCallId, toolName: call.toolName, parameters: call.arguments, result: `output-${index + 1}` }],
    })),
  ]);
  const page = await current.getMessagePage('conversation-1', { limit: 50, maxBytes: 256 * 1024 });
  if (page.reset) throw new Error('unexpected reset');
  expect(page.items.filter(item => item.role === 'tool')).toHaveLength(24);
  const selected = page.items.find(item => item.messageId === 'batch-result-24')!;
  expect(selected.metadata?.toolActivity).toMatchObject([{ name: 'inspect', callId: 'batch-call-24', inputTruncated: true }]);
  const result = await current.readMessageDetailPage({ identity: selected, maxBytes: 32768, toolInput: { name: 'inspect', callId: 'batch-call-24', index: 0 } });
  expect(result?.text).toBe('query: argument-24');
  const original = await current.readMessageDetailPage({
    identity: page.items.find(item => item.messageId === 'batch')!,
    maxBytes: 32768,
    toolInput: { name: 'inspect', callId: 'batch-call-24', index: 23 },
  });
  expect(original?.text).toBe(result?.text);
});

it('replicates existing and future conversations bidirectionally through real SQLite event stores into an open directory', async () => {
  const source = new MobileAgentStorage(() => Promise.resolve(createTestDatabase()));
  const destination = new MobileAgentStorage(() => Promise.resolve(createTestDatabase()));
  const peer: ChatSyncPeer = {
    nodeId: 'desktop-fixture',
    exchangeVersionFrontierPage: async (offered, after, includeRemote, conversationIds) => {
      const remotePage = includeRemote ? await source.getEventVersionFrontierPage({ limit: 128, after, conversationIds }) : { items: [] };
      const known = await source.getEventVersionFrontiersForKeys(offered);
      return {
        remotePage,
        missingForRemote: offered.flatMap(frontier => {
          const current = known.find(item => item.conversationId === frontier.conversationId && item.originNodeId === frontier.originNodeId)?.maxContiguousOriginSequence ?? 0;
          return current < frontier.maxContiguousOriginSequence
            ? [{ conversationId: frontier.conversationId, originNodeId: frontier.originNodeId, fromExclusive: current, toInclusive: frontier.maxContiguousOriginSequence }]
            : [];
        }),
      };
    },
    pullMissingEvents: async (conversationId, ranges, after) => {
      const page = await source.getConversationEventPage(conversationId, { limit: 128, direction: 'forward', ranges, after });
      return { items: page.items, ...(page.hasMoreAfter ? { nextCursor: page.endCursor } : {}) };
    },
    pushEvents: events => source.insertEventsIfAbsent(events),
  };
  const engine = new ChatSyncEngine({ nodeId: 'phone-fixture', storage: destination, peers: () => [peer], failOnMessageSyncError: true });
  const directory = new MobileConversationDirectoryController(destination);
  await directory.start();
  const seed = async (store: MobileAgentStorage, conversationId: string, originNodeId: string) => {
    await store.insertMessagesIfAbsent([{ ...message(conversationId + '-root', 1), conversationId, originNodeId }]);
  };
  try {
    for (const id of ['main', 'secondary-a', 'secondary-b']) await seed(source, id, 'desktop-fixture');
    await seed(destination, 'phone-existing', 'phone-fixture');
    expect((await engine.syncOnce()).complete).toBe(true);
    // Wait for the directory read queued by the committed event notification.
    for (let index = 0; index < 100 && directory.getSnapshot().total !== 4; index++) await Promise.resolve();
    expect(directory.getSnapshot().items.map(item => item.conversationId).sort()).toEqual(['main', 'phone-existing', 'secondary-a', 'secondary-b']);
    await seed(source, 'desktop-future', 'desktop-fixture');
    await seed(destination, 'phone-future', 'phone-fixture');
    expect((await engine.syncOnce()).complete).toBe(true);
    for (let index = 0; index < 100 && directory.getSnapshot().total !== 6; index++) await Promise.resolve();
    expect(directory.getSnapshot().total).toBe(6);
    const remoteDirectory = await source.listConversationsPage({ limit: 20, maxBytes: 256 * 1024 });
    expect(remoteDirectory).toMatchObject({ total: 6 });
  } finally {
    directory.dispose();
  }
});
