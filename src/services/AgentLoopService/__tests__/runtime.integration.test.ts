jest.mock('ai', () => ({}), { virtual: true });
jest.mock('expo-file-system', () => ({
  Directory: jest.fn(),
  File: jest.fn(),
  Paths: { document: {} },
}));
jest.mock('expo-sqlite', () => ({ openDatabaseAsync: jest.fn() }));
jest.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: () => ({ remove: jest.fn() }) },
}));
jest.mock('expo-crypto', () => {
  const { randomFillSync, randomUUID, webcrypto } = jest.requireActual<typeof import('node:crypto')>('node:crypto');
  return {
    CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
    digest: (_algorithm: string, bytes: Uint8Array) =>
      webcrypto.subtle.digest(
        'SHA-256',
        Uint8Array.from(bytes),
      ),
    getRandomValues: <T extends ArrayBufferView | null>(value: T): T => {
      if (!value || value instanceof DataView) throw new TypeError('integer typed array required');
      randomFillSync(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
      return value;
    },
    randomUUID,
  };
});

import Database from 'better-sqlite3';
import type { AgentDefinition, ILLMProvider, PortableLlmRequest, PortableLlmStreamPart } from 'memeloop/mobile';

import { createMobileAgentSessionClients } from '../../../pages/AgentChat/agentSessionClients';
import { saveConversationModel } from '../../../pages/AgentChat/conversationModels';
import { MobileRemoteExecutionAdapter } from '../../../pages/AgentChat/remoteExecutionAdapter';
import { type AgentSqlDatabase, MobileAgentStorage } from '../../AgentStorageService';
import { installMobileCrypto } from '../../MobileCryptoService';
import { MobileAgentLoopService } from '..';
import { createMobileModelRegistry } from '../modelRoutes';
import { readMobileWorkflow } from '../workflows';

const openTestDatabases = new Set<Database.Database>();

function betterSqliteBindings(source: string, parameters: readonly unknown[]): unknown[] {
  const numbered = [...source.matchAll(/\?([1-9]\d*)/gu)].map(match => Number(match[1]));
  if (numbered.length === 0) return [...parameters];
  const maximum = Math.max(...numbered);
  const named = Object.fromEntries([...new Set(numbered)].map(index => [String(index), parameters[index - 1]]));
  // Expo SQLite binds a flat array by SQLite parameter slot. better-sqlite3
  // requires numbered slots as one object and subsequent anonymous slots as
  // positional arguments, so this test boundary preserves the native meaning.
  return [named, ...parameters.slice(maximum)];
}

function testDatabase(): AgentSqlDatabase {
  const database = new Database(':memory:');
  openTestDatabases.add(database);
  return {
    execAsync(source) {
      database.exec(source);
      return Promise.resolve();
    },
    getAllAsync<T>(source: string, parameters = []) {
      return Promise.resolve(database.prepare(source).all(...betterSqliteBindings(source, parameters)) as T[]);
    },
    getFirstAsync<T>(source: string, parameters = []) {
      return Promise.resolve((database.prepare(source).get(...betterSqliteBindings(source, parameters)) as T | undefined) ?? null);
    },
    runAsync(source, parameters = []) {
      const result = database.prepare(source).run(...betterSqliteBindings(source, parameters));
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

describe('Mobile real MemeLoop runtime without WebCrypto', () => {
  const nativeStructuredClone = globalThis.structuredClone;
  beforeAll(() => {
    // Node's native clone escapes Jest's VM realm. Restore plain-object/array
    // prototypes to this realm while keeping native cloning and rejection semantics.
    globalThis.structuredClone = <T>(value: T, options?: StructuredSerializeOptions): T => {
      const cloned = nativeStructuredClone(value, options);
      const visited = new WeakSet<object>();
      const rehome = (item: unknown): void => {
        if (!item || typeof item !== 'object' || visited.has(item)) return;
        visited.add(item);
        if (Array.isArray(item)) {
          Object.setPrototypeOf(item, Array.prototype);
          item.forEach(rehome);
        } else if (Object.prototype.toString.call(item) === '[object Object]') {
          Object.setPrototypeOf(item, Object.prototype);
          Object.values(item).forEach(rehome);
        }
      };
      rehome(cloned);
      return cloned;
    };
  });
  afterAll(() => {
    globalThis.structuredClone = nativeStructuredClone;
  });
  afterEach(() => {
    for (const connection of openTestDatabases) {
      if (connection.open) connection.close();
    }
    openTestDatabases.clear();
  });

  it('runs with only a paired model, keeps its owner across parameter edits and fails closed after revocation', async () => {
    installMobileCrypto();
    const storage = new MobileAgentStorage(() => Promise.resolve(testDatabase()));
    const conversationId = 'shared-model';
    const selection = { ownerPeerId: 'desktop', providerId: 'shared', modelId: 'model' };
    const local = { name: 'unconfigured', chat: jest.fn() };
    const requests: PortableLlmRequest[] = [];
    const remote: ILLMProvider = {
      name: 'shared',
      async *chat(request) {
        await Promise.resolve();
        requests.push(request);
        yield { type: 'text-delta', id: 'answer', text: 'done' };
        yield { type: 'finish', finishReason: 'stop' };
      },
    };
    let allowed = true;
    let sequence = 0;
    const service = new MobileAgentLoopService(local, 'phone', storage, namespace => `${namespace}-${++sequence}`, null, createMobileModelRegistry([]), {
      resolvePeerModelRoute: config => {
        if (!allowed) return Promise.reject(new Error('revoked'));
        return Promise.resolve({
          ...config,
          parameters: config.parameters ?? {},
          remote: true,
          apiMode: 'responses',
          wireModelId: 'wire',
          provider: remote,
          catalogModel: { id: 'model', name: 'Shared', reasoning: true, reasoningEfforts: ['low', 'max'], attachment: false, toolCall: true },
        });
      },
    });
    try {
      await storage.appendLocalEvent({
        conversationId,
        kind: 'metadataPatch',
        eventId: 'initial-meta',
        timestamp: 1,
        originNodeId: 'phone',
        patch: { definitionId: 'memeloop:general-assistant', executionPeerId: 'phone', isUserInitiated: true, instanceDelta: { agentFrameworkConfig: { prompts: [] } } },
      });
      await saveConversationModel(storage, conversationId, 'phone', selection, 'select-peer');
      expect((await service.getConversationModelParameters(conversationId)).model?.reasoningEfforts).toEqual(['low', 'max']);
      await service.setConversationModelParameters(conversationId, { ...selection, parameters: { temperature: 0.4 } });
      expect(await storage.getConversationMeta(conversationId)).toMatchObject({
        executionPeerId: 'phone',
        instanceDelta: { agentFrameworkConfig: { prompts: [] }, modelConfig: { ...selection, parameters: { temperature: 0.4 } } },
      });
      await expect(service.setConversationModelParameters(conversationId, { ...selection, ownerPeerId: 'other' })).rejects.toThrow('conversation_model_changed');
      const result = await service.sendMessage(conversationId, 'Hello');
      expect(result.error).toBeUndefined();
      expect(requests).toHaveLength(1);
      allowed = false;
      await expect(service.getConversationModelParameters(conversationId)).rejects.toThrow('revoked');
      expect(local.chat).not.toHaveBeenCalled();
    } finally {
      await service.shutdown();
    }
  });

  it('returns selected catalog capabilities for generated routes and custom compatible accounts', async () => {
    const { EMBEDDED_MODEL_CATALOG } = jest.requireActual<typeof import('memeloop/model-catalog')>('memeloop/model-catalog');
    const storage = new MobileAgentStorage(() => Promise.resolve(testDatabase()));
    const model = {
      id: 'vendor/reasoning',
      name: 'Reasoning',
      reasoning: true,
      attachment: false,
      toolCall: true,
      reasoningEfforts: ['low', 'high'] as const,
      temperature: false,
      limit: { context: 262144, input: 250000, output: 16384 },
    };
    const catalog = {
      ...EMBEDDED_MODEL_CATALOG,
      providers: [
        { id: 'other-preset', name: 'Other', env: [], models: [{ ...model, reasoningEfforts: ['low'] as const }] },
        { id: 'selected-preset', name: 'Selected', env: [], models: [model] },
      ],
    };
    const route = { providerId: 'provider-generated', modelId: 'model-generated', wireModelId: model.id, apiMode: 'responses' as const };
    const provider: ILLMProvider = { name: route.providerId, async *chat() {} };
    const registry = createMobileModelRegistry([{ provider, route, catalogProviderId: 'selected-preset' }], catalog);
    expect(registry.resolve(route.providerId, route.modelId).limit).toEqual(model.limit);
    const override = createMobileModelRegistry([{ provider, route: { ...route, limit: { context: 258000 } }, catalogProviderId: 'selected-preset' }], catalog);
    expect(override.resolve(route.providerId, route.modelId).limit).toEqual({ ...model.limit, context: 258000 });
    const service = new MobileAgentLoopService(provider, 'phone-peer', storage, namespace => namespace + ':catalog', route, registry);
    try {
      await storage.appendLocalEvent({
        conversationId: 'catalog-parameters',
        eventId: 'catalog-meta',
        kind: 'metadataPatch',
        originNodeId: 'phone-peer',
        timestamp: 1,
        patch: { definitionId: 'memeloop:general-assistant', isUserInitiated: true },
      });
      const parameters = await service.getConversationModelParameters('catalog-parameters');
      expect(parameters).toMatchObject({ selection: { providerId: route.providerId, modelId: route.modelId }, model });
      expect((await service.setConversationModelParameters('catalog-parameters', { ...parameters.selection, parameters: { reasoningEffort: 'high' } })).selection.parameters)
        .toEqual({ reasoningEffort: 'high' });
      const custom = createMobileModelRegistry([{ provider, route }], { ...catalog, providers: [catalog.providers[1]] });
      expect(custom.getCatalogModel?.(route.providerId, route.modelId)).toEqual(model);
    } finally {
      await service.shutdown();
    }
  });

  it('uses the selected small model for compact-first, excluding the pending draft, and keeps the original transcript', async () => {
    installMobileCrypto();
    const storage = new MobileAgentStorage(() => Promise.resolve(testDatabase()));
    const conversationId = 'compact-first';
    const definitionId = 'memeloop:general-assistant';
    await storage.appendLocalEvent({
      conversationId,
      kind: 'metadataPatch',
      eventId: 'compact-meta',
      timestamp: 1,
      originNodeId: 'phone-peer',
      patch: { definitionId, isUserInitiated: true },
    });
    const requests: PortableLlmRequest[] = [];
    const provider: ILLMProvider = {
      name: 'offline-provider',
      async *chat(request) {
        requests.push(request);
        yield Promise.resolve({ type: 'text-delta' as const, id: 'answer', text: request.logicalModelId === 'small' ? 'TRANSFER-ONLY' : 'answer' });
        yield { type: 'finish', finishReason: 'stop' };
      },
    };
    const route = { providerId: 'offline-provider', modelId: 'main', wireModelId: 'main', apiMode: 'responses' as const };
    const small = { ...route, modelId: 'small', wireModelId: 'small' };
    const registry = createMobileModelRegistry([{ provider, route }, { provider, route: small }]);
    let sequence = 0;
    const service = new MobileAgentLoopService(provider, 'phone-peer', storage, namespace => `${namespace}:compact-${++sequence}`, route, registry, {
      getWorkflowSettings: () => ({ defaultSendMode: 'queue', manualModel: 'free' }),
      getSmallModel: () => ({ providerId: small.providerId, modelId: small.modelId }),
    });
    try {
      expect(await readMobileWorkflow(storage, conversationId, { 'builtin:agent-tool-loop/default': { defaultSendMode: 'queue' } })).toMatchObject({ defaultSendMode: 'queue' });
      expect((await service.sendMessage(conversationId, 'OLD-QUESTION')).state).toBe('completed');
      const result = await service.executePreparedMessage({
        conversationId,
        definitionId,
        requestId: 'compact-request',
        turnId: 'compact-turn',
        message: 'NEW-DRAFT',
        sendMode: 'compactFirst',
      });
      if (result.error) throw result.error;
      expect(requests.map(request => request.logicalModelId)).toEqual(['main', 'small', 'main']);
      expect(JSON.stringify(requests[1].messages)).toContain('OLD-QUESTION');
      expect(JSON.stringify(requests[1].messages)).not.toContain('NEW-DRAFT');
      expect(JSON.stringify(requests[2].messages)).toContain('TRANSFER-ONLY');
      expect(JSON.stringify(requests[2].messages).match(/NEW-DRAFT/g)).toHaveLength(1);
      const page = await storage.getMessagePage(conversationId, { limit: 50, maxBytes: 262144 });
      if (page.reset) throw new Error('unexpected reset');
      expect(page.items.filter(message => message.role === 'user').map(message => message.content)).toEqual(['OLD-QUESTION', 'NEW-DRAFT']);
    } finally {
      await service.shutdown();
    }
  });

  it('continues a completed persisted conversation through the real session adapter without another user root', async () => {
    installMobileCrypto();
    const database = testDatabase();
    const storage = new MobileAgentStorage(() => Promise.resolve(database));
    const conversationId = 'continue-completed';
    await storage.appendLocalEvent({
      eventId: 'continue-meta',
      conversationId,
      kind: 'metadataPatch',
      originNodeId: 'phone-peer',
      timestamp: 1,
      patch: { definitionId: 'memeloop:general-assistant', title: conversationId },
    });
    let calls = 0;
    const provider: ILLMProvider = {
      name: 'continuation-provider',
      async *chat() {
        calls += 1;
        yield Promise.resolve({ type: 'text-delta' as const, id: 'answer', text: `answer-${calls}` });
        yield { type: 'finish', finishReason: 'stop' };
      },
    };
    let sequence = 0;
    const service = new MobileAgentLoopService(provider, 'phone-peer', storage, namespace => `${namespace}:continue-${++sequence}`);
    const adapter = new MobileRemoteExecutionAdapter({
      createId: () => `continue-${++sequence}`,
      localPeerId: 'phone-peer',
      storage,
      getLocalLoopService: () => Promise.resolve(service),
      getActiveLocalLoopService: () => service,
      createRemoteClient: jest.fn(),
      syncConversation: jest.fn(),
    });
    adapter.switchTarget(conversationId, { kind: 'local' });
    const clients = createMobileAgentSessionClients(storage, {
      cancel: async () => {},
      delete: jest.fn(),
      retry: jest.fn(),
      send: jest.fn(),
      continueConversation: (id, requestId, signal) => adapter.continueConversation(id, requestId, signal),
      subscribeToTransientMessages: () => () => {},
    });
    try {
      expect((await service.sendMessage(conversationId, 'first question')).state).toBe('completed');
      await clients.conversationClient.continueConversation!(conversationId, 'continue-request');
      expect(calls).toBe(2);
      const page = await storage.getMessagePage(conversationId, { limit: 50, maxBytes: 262144 });
      if (page.reset) throw new Error('unexpected reset');
      expect(page.items.filter(message => message.role === 'user')).toHaveLength(1);
      expect(page.items.some(message => message.content === 'answer-2')).toBe(true);
      expect(new Set(page.items.map(message => message.turnId)).size).toBe(1);
    } finally {
      await adapter.dispose();
      await service.shutdown();
    }
  });

  it('admits a queued draft before the running provider finishes and cancels only the current run', async () => {
    installMobileCrypto();
    const storage = new MobileAgentStorage(() => Promise.resolve(testDatabase()));
    const conversationId = 'queue-while-busy';
    await storage.appendLocalEvent({
      conversationId,
      kind: 'metadataPatch',
      eventId: 'busy-meta',
      originNodeId: 'phone-peer',
      timestamp: 1,
      patch: { definitionId: 'memeloop:general-assistant', isUserInitiated: true },
    });
    let release!: () => void;
    let firstStarted!: () => void;
    let queued!: () => void;
    const blocked = new Promise<void>(resolve => {
      release = resolve;
    });
    const started = new Promise<void>(resolve => {
      firstStarted = resolve;
    });
    const admitted = new Promise<void>(resolve => {
      queued = resolve;
    });
    const requests: PortableLlmRequest[] = [];
    const provider: ILLMProvider = {
      name: 'offline-queue',
      async *chat(request) {
        requests.push(request);
        if (requests.length === 1) {
          firstStarted();
          await blocked;
        }
        yield { type: 'text-delta', id: 'answer', text: 'finished' };
        yield { type: 'finish', finishReason: 'stop' };
      },
    };
    let sequence = 0;
    const service = new MobileAgentLoopService(provider, 'phone-peer', storage, namespace => `${namespace}:queue-${++sequence}`);
    const adapter = new MobileRemoteExecutionAdapter({
      createId: () => `queue-${++sequence}`,
      localPeerId: 'phone-peer',
      storage,
      getLocalLoopService: () => Promise.resolve(service),
      getActiveLocalLoopService: () => service,
      createRemoteClient: jest.fn(),
      syncConversation: jest.fn(),
    });
    adapter.switchTarget(conversationId, { kind: 'local' });
    try {
      const first = adapter.execute(conversationId, 'first');
      await Promise.race([started, first]);
      const second = adapter.execute(conversationId, 'second', undefined, undefined, undefined, 'queue', queued);
      await Promise.race([admitted, second]);
      expect(requests).toHaveLength(1);
      expect(await storage.listActive()).toHaveLength(2);
      await adapter.cancel(conversationId);
      release();
      await Promise.all([first, second]);
      expect(requests).toHaveLength(2);
      expect(JSON.stringify(requests[1].messages)).toContain('second');
      expect(await storage.listActive()).toEqual([]);
    } finally {
      release();
      await adapter.dispose();
      await service.shutdown();
    }
  });

  it('uses reference roots for idle inbox wakes and defers busy delivery until completion', async () => {
    installMobileCrypto();
    const database = testDatabase();
    const storage = new MobileAgentStorage(() => Promise.resolve(database));
    for (const conversationId of ['inbox-source', 'inbox-target']) {
      await storage.appendLocalEvent({
        conversationId,
        eventId: conversationId + '-meta',
        kind: 'metadataPatch',
        originNodeId: 'phone-peer',
        timestamp: 1,
        patch: { definitionId: 'memeloop:general-assistant', title: conversationId },
      });
    }
    let release!: () => void;
    const blocked = new Promise<void>(resolve => {
      release = resolve;
    });
    const requests: PortableLlmRequest[] = [];
    const provider: ILLMProvider = {
      name: 'test-provider',
      async *chat(request): AsyncIterable<PortableLlmStreamPart> {
        requests.push(request);
        if (requests.length === 1) await blocked;
        yield { type: 'text-delta', id: 'answer', text: 'received' };
        yield { type: 'finish', finishReason: 'stop' };
      },
    };
    let sequence = 0;
    const service = new MobileAgentLoopService(provider, 'phone-peer', storage, namespace => namespace + ':inbox-' + String(++sequence));
    const input = { requestId: 'inbox-first', sourceConversationId: 'inbox-source', recipientConversationIds: ['inbox-target'], text: 'real source text' };
    try {
      await service.deliverConversationMention(input);
      for (let attempt = 0; attempt < 100 && requests.length === 0; attempt++) await new Promise(resolve => setTimeout(resolve, 5));
      expect(requests).toHaveLength(1);
      expect(await storage.hasActiveConversationRun('inbox-target')).toBe(true);
      await service.deliverConversationMention({ ...input, requestId: 'inbox-busy', text: 'arrived while busy' });
      expect(requests).toHaveLength(1);
      expect(await storage.inbox.listPending({ conversationId: 'inbox-target' })).toHaveLength(1);
      const target = await storage.getMessagePage('inbox-target', { limit: 20, maxBytes: 262144 });
      expect('items' in target && target.items.some(message => message.metadata?.conversationInbox && message.content === input.text)).toBe(true);
      release();
      for (let attempt = 0; attempt < 200; attempt++) {
        if (requests.length >= 2 && !await storage.hasActiveConversationRun('inbox-target')) break;
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      expect(requests).toHaveLength(2);
      expect(requests.every(request => request.conversationId === 'inbox-target')).toBe(true);
      expect(JSON.stringify(requests)).not.toContain('Process newly delivered conversation inbox messages.');
      await service.deliverConversationMention(input);
      expect(requests).toHaveLength(2);
    } finally {
      release();
      await service.shutdown();
    }
  });

  it.each(['builtin', 'source'] as const)('preserves a SQLite-saved %s script reference and applies the native module boundary', async kind => {
    installMobileCrypto();
    const database = testDatabase();
    const storage = new MobileAgentStorage(() => Promise.resolve(database));
    const definition: AgentDefinition = {
      id: `saved-${kind}-definition`,
      name: `Saved ${kind} workflow`,
      description: 'Native module boundary fixture',
      systemPrompt: '',
      tools: [],
      version: '1',
      loopId: 'agent-tool-loop',
      scriptReference: kind === 'builtin'
        ? { kind: 'builtin', id: 'builtin:agent-tool-loop/default' }
        : { kind: 'source', name: 'saved-personal-loop.mjs', source: 'export default async function run(ctx) { ctx.finish("CUSTOM_MJS_EXECUTED"); }' },
    };
    const conversationId = `saved-${kind}-conversation`;
    await storage.appendLocalEvent({
      conversationId,
      eventId: `saved-${kind}-metadata`,
      kind: 'metadataPatch',
      originNodeId: 'phone-peer',
      timestamp: 1,
      patch: { definitionId: definition.id, isUserInitiated: true },
    });
    await database.runAsync('INSERT INTO definitions (id, definitionJson) VALUES (?, ?)', [definition.id, JSON.stringify(definition)]);
    expect(await storage.getAgentDefinition(definition.id)).toEqual(definition);
    let calls = 0;
    const provider: ILLMProvider = {
      name: 'test-provider',
      async *chat(): AsyncIterable<PortableLlmStreamPart> {
        await Promise.resolve();
        calls += 1;
        yield { type: 'text-delta', id: 'saved-definition', text: 'STATIC_BUILTIN_EXECUTED' };
        yield { type: 'finish', finishReason: 'stop' };
      },
    };
    let sequence = 0;
    const service = new MobileAgentLoopService(provider, 'phone-peer', storage, namespace => `${namespace}:${kind}-${++sequence}`);
    try {
      const capability = service.supportsGoal({ conversationId, definitionId: definition.id });
      if (kind === 'builtin') expect(await capability).toBe(true);
      else await expect(capability).rejects.toThrow();
      const result = await service.sendMessage(conversationId, 'Run the saved workflow');
      expect(result.state).toBe(kind === 'builtin' ? 'completed' : 'failed');
      expect(calls).toBe(kind === 'builtin' ? 1 : 0);
      const page = await storage.getMessagePage(conversationId, { limit: 50, maxBytes: 262_144 });
      expect('items' in page).toBe(true);
      if ('items' in page) {
        expect(page.items.some(item => item.content === 'STATIC_BUILTIN_EXECUTED')).toBe(kind === 'builtin');
        expect(page.items.some(item => item.content === 'CUSTOM_MJS_EXECUTED')).toBe(false);
      }
      expect((await storage.getAgentDefinition(definition.id))?.scriptReference).toEqual(definition.scriptReference);
    } finally {
      await service.shutdown();
    }
  });

  it('rejects local Goal creation for a plain workflow and refreshes capabilities after its MJS changes', async () => {
    installMobileCrypto();
    const database = testDatabase();
    const storage = new MobileAgentStorage(() => Promise.resolve(database));
    const definition: AgentDefinition = { id: 'plain', name: 'Plain', description: 'Plain workflow', tools: [], systemPrompt: '', version: '1', loopId: 'agent-tool-loop' };
    const conversationId = 'plain-chat';
    await storage.appendLocalEvent({
      conversationId,
      eventId: 'plain-meta',
      kind: 'metadataPatch',
      originNodeId: 'phone-peer',
      timestamp: 1,
      patch: { definitionId: definition.id },
    });
    await database.runAsync('INSERT INTO definitions (id, definitionJson) VALUES (?, ?)', [definition.id, JSON.stringify(definition)]);
    const provider: ILLMProvider = {
      name: 'test-provider',
      async *chat() {
        await Promise.resolve();
        yield { type: 'finish', finishReason: 'stop' };
      },
    };
    const service = new MobileAgentLoopService(provider, 'phone-peer', storage, namespace => namespace);
    try {
      const input = { conversationId, definitionId: definition.id };
      expect(await service.supportsGoal(input)).toBe(false);
      await expect(service.goals.start({ ...input, objective: 'Do the work' })).rejects.toThrow('goal_workflow_unsupported');
      expect(await storage.goals.get(conversationId)).toBeNull();
      definition.scriptReference = { kind: 'builtin', id: 'builtin:agent-tool-loop/default' };
      await database.runAsync('UPDATE definitions SET definitionJson = ? WHERE id = ?', [JSON.stringify(definition), definition.id]);
      expect(await service.supportsGoal(input)).toBe(true);
    } finally {
      await service.shutdown();
    }
  });

  it('continues a persisted local goal after orderly runtime replacement and finishes through the actual goal tool', async () => {
    installMobileCrypto();
    const storage = new MobileAgentStorage(() => Promise.resolve(testDatabase()));
    const conversationId = 'goal-restart-conversation';
    await storage.appendLocalEvent({
      conversationId,
      eventId: 'goal-restart-meta',
      kind: 'metadataPatch',
      originNodeId: 'phone-peer',
      timestamp: 1,
      patch: { definitionId: 'memeloop:general-assistant', isUserInitiated: true },
    });
    let requests = 0;
    const provider: ILLMProvider = {
      name: 'test-provider',
      async *chat(request): AsyncIterable<PortableLlmStreamPart> {
        requests += 1;
        if (requests <= 2) expect(JSON.stringify(request.tools)).toContain('"goal"');
        if (requests === 1) {
          yield { type: 'text-delta', id: 'progress', text: 'First goal round started' };
          await new Promise<void>(resolve => {
            if (request.signal?.aborted) resolve();
            else {request.signal?.addEventListener('abort', () => {
                resolve();
              }, { once: true });}
          });
          request.signal?.throwIfAborted();
        } else if (requests === 2) {
          yield {
            type: 'tool-call',
            toolCallId: 'finish-mobile-goal',
            toolName: 'goal',
            input: { action: 'complete', evidence: 'Verified the restored local goal and saved its result.' },
          };
          yield { type: 'finish', finishReason: 'tool-calls' };
          return;
        } else {
          yield { type: 'text-delta', id: 'done', text: 'MOBILE_LOCAL_GOAL_COMPLETED' };
        }
        yield { type: 'finish', finishReason: 'stop' };
      },
    };
    let sequence = 0;
    const createService = () => new MobileAgentLoopService(provider, 'phone-peer', storage, namespace => `${namespace}:goal-${++sequence}`);
    const first = createService();
    await first.goals.start({ conversationId, definitionId: 'memeloop:general-assistant', objective: 'Keep the objective across restart.' });
    const waitFor = async (predicate: () => Promise<boolean>) => {
      const deadline = Date.now() + 5000;
      while (!await predicate()) {
        if (Date.now() >= deadline) throw new Error('local goal acceptance timed out');
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    };
    await waitFor(() => Promise.resolve(requests === 1));
    await first.shutdown();
    expect(await storage.goals.get(conversationId)).toMatchObject({ status: 'active', objective: 'Keep the objective across restart.' });
    expect((await storage.goals.get(conversationId))?.pendingRound).toBeUndefined();
    const second = createService();
    try {
      await second.initializeGoals();
      await waitFor(async () => {
        const page = await storage.getMessagePage(conversationId, { limit: 50, maxBytes: 262_144 });
        return 'items' in page && page.items.some(item => item.content === 'MOBILE_LOCAL_GOAL_COMPLETED');
      });
      expect(await second.goals.get(conversationId)).toMatchObject({
        status: 'completed',
        round: 2,
        objective: 'Keep the objective across restart.',
        evidence: 'Verified the restored local goal and saved its result.',
      });
    } finally {
      await second.shutdown();
    }
  });

  it('keeps persisted model selections executable after the default account changes', async () => {
    installMobileCrypto();
    const storage = new MobileAgentStorage(() => Promise.resolve(testDatabase()));
    const requests: Array<{ adapter: string; request: PortableLlmRequest }> = [];
    const bindings = [
      { providerId: 'current-account', modelId: 'selected-model', wireModelId: 'new-wire', apiMode: 'responses' as const },
      { providerId: 'old-account', modelId: 'selected-model', wireModelId: 'old-wire', apiMode: 'chat-completions' as const },
      { providerId: 'old-account', modelId: 'reasoning-model', wireModelId: 'reasoning-wire', apiMode: 'responses' as const },
    ].map(route => ({
      route,
      provider: {
        name: route.providerId,
        async *chat(request: PortableLlmRequest): AsyncIterable<PortableLlmStreamPart> {
          await Promise.resolve();
          requests.push({ adapter: route.wireModelId, request });
          yield { type: 'text-delta', id: 'answer', text: 'done' };
          yield { type: 'finish', finishReason: 'stop' };
        },
      },
    }));
    let sequence = 0;
    const service = new MobileAgentLoopService(
      bindings[0].provider,
      'phone-peer',
      storage,
      namespace => `${namespace}:route-${++sequence}`,
      bindings[0].route,
      createMobileModelRegistry(bindings),
    );
    try {
      for (const [index, { route }] of bindings.entries()) {
        const conversationId = `persisted-route-${index}`;
        const selection = { providerId: route.providerId, modelId: route.modelId, parameters: { temperature: 0.3 } };
        await storage.appendLocalEvent({
          conversationId,
          eventId: `${conversationId}-meta`,
          kind: 'metadataPatch',
          originNodeId: 'phone-peer',
          timestamp: 1,
          patch: { definitionId: 'memeloop:general-assistant', isUserInitiated: true, ...(index === 0 ? {} : { instanceDelta: { modelConfig: selection } }) },
        });
        expect((await service.getConversationModelParameters(conversationId)).selection).toMatchObject({ providerId: route.providerId, modelId: route.modelId });
        const inputText = 'continue existing work';
        const preview = await service.preparePromptPreview(conversationId, inputText, new AbortController().signal);
        expect(preview.prepared.request.stream).toBe(true);
        expect(preview.prepared.request).toMatchObject({ providerId: route.providerId, logicalModelId: route.modelId, wireModelId: route.wireModelId, apiMode: route.apiMode });
        expect(service.getLatestModelRequest(conversationId)).toBeUndefined();
        expect(await service.sendMessage(conversationId, inputText)).toMatchObject({ state: 'completed' });
        const latest = service.getLatestModelRequest(conversationId);
        const { signal: _signal, ...projected } = preview.prepared.request;
        expect(latest?.request).toEqual(projected);
        expect(latest?.request.messages).toEqual(requests.at(-1)?.request.messages);
        expect(latest?.provenance).toHaveLength(latest!.request.messages.length);
        expect(latest?.request).not.toHaveProperty('signal');
        if (index > 0) expect(service.getLatestModelRequest(`persisted-route-${index - 1}`)).toBeUndefined();
        await service.preparePromptPreview(conversationId, 'not sent', new AbortController().signal);
        expect(service.getLatestModelRequest(conversationId)).toBe(latest);
        expect(requests.at(-1)).toMatchObject({
          adapter: route.wireModelId,
          request: {
            providerId: route.providerId,
            logicalModelId: route.modelId,
            wireModelId: route.wireModelId,
            apiMode: route.apiMode,
            ...(index === 0 ? {} : { temperature: 0.3 }),
          },
        });
      }
    } finally {
      await service.shutdown();
    }
    expect(service.getLatestModelRequest(`persisted-route-${bindings.length - 1}`)).toBeUndefined();
  });

  it('uses canonical conversation model and framework overrides in preview and actual execution', async () => {
    installMobileCrypto();
    const storage = new MobileAgentStorage(() => Promise.resolve(testDatabase()));
    await storage.appendLocalEvent({
      conversationId: 'override-conversation',
      eventId: 'override-meta',
      kind: 'metadataPatch',
      originNodeId: 'phone-peer',
      timestamp: 1,
      patch: { definitionId: 'memeloop:general-assistant', isUserInitiated: true },
    });
    const requests: PortableLlmRequest[] = [];
    const provider: ILLMProvider = {
      name: 'test-provider',
      async *chat(request): AsyncIterable<PortableLlmStreamPart> {
        await Promise.resolve();
        requests.push(request);
        yield { type: 'text-delta', id: 'answer', text: 'done' };
        yield { type: 'finish', finishReason: 'stop' };
      },
    };
    let sequence = 0;
    const service = new MobileAgentLoopService(provider, 'phone-peer', storage, namespace => `${namespace}:override-${++sequence}`, {
      apiMode: 'chat-completions',
      modelId: 'test-model',
      wireModelId: 'wire-test',
      providerId: provider.name,
    });
    try {
      for (const temperature of [0.2, 0.8]) {
        const parameters = { temperature, maxOutputTokens: 1234, reasoningEffort: 'low' as const };
        await service.setConversationModelParameters('override-conversation', {
          providerId: provider.name,
          modelId: 'test-model',
          parameters,
        });
        const metadata = await storage.getConversationMeta('override-conversation');
        await storage.appendLocalEvent({
          conversationId: 'override-conversation',
          eventId: `framework-${temperature}`,
          kind: 'metadataPatch',
          originNodeId: 'phone-peer',
          timestamp: Date.now(),
          patch: {
            instanceDelta: {
              ...metadata?.instanceDelta,
              agentFrameworkConfig: { prompts: [{ id: 'custom', role: 'system', text: `INSTANCE MARKER ${temperature}` }], plugins: [] },
            },
          },
        });
        const preview = await service.preparePromptPreview('override-conversation', 'preview', new AbortController().signal);
        expect(preview.prepared.request).toMatchObject({ ...parameters, wireModelId: 'wire-test' });
        expect(JSON.stringify(preview.prepared.request.messages)).toContain(`INSTANCE MARKER ${temperature}`);
        expect(await service.sendMessage('override-conversation', `execute ${temperature}`)).toMatchObject({ state: 'completed' });
        expect(requests.at(-1)).toMatchObject({ ...parameters, wireModelId: 'wire-test' });
        expect(JSON.stringify(requests.at(-1)?.messages)).toContain(`INSTANCE MARKER ${temperature}`);
      }
      const id = 'override-conversation';
      const sent = service.getLatestModelRequest(id);
      const before = await storage.getConversationMeta(id);
      const { definitionId, definition } = await service.preparePromptPreview(id, undefined, new AbortController().signal);
      const prompts = definition.agentFrameworkConfig!.prompts;
      const path = ['prompts', prompts[0].id];
      await service.savePromptSource(id, definitionId, prompts, path, 'new local source');
      await expect(service.savePromptSource(id, definitionId, prompts, path, 'stale')).rejects.toThrow('prompt_source_changed');
      expect(await storage.getConversationMeta(id)).toMatchObject({
        instanceDelta: { modelConfig: before?.instanceDelta?.modelConfig, agentFrameworkConfig: { prompts: [{ text: 'new local source' }], plugins: [] } },
      });
      expect(service.getLatestModelRequest(id)).toBe(sent);
      expect(requests).toHaveLength(2);
    } finally {
      await service.shutdown();
    }
  });
  it('sends, executes a tool round and atomically retries with Expo crypto only', async () => {
    const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: undefined,
      writable: true,
    });
    installMobileCrypto();
    expect(typeof globalThis.crypto.randomUUID).toBe('function');
    expect(typeof globalThis.crypto.getRandomValues).toBe('function');
    expect(globalThis.crypto.subtle).toBeUndefined();

    try {
      const storage = new MobileAgentStorage(() => Promise.resolve(testDatabase()));
      await storage.appendLocalEvent({
        conversationId: 'real-runtime-conversation',
        eventId: 'real-runtime-metadata',
        kind: 'metadataPatch',
        originNodeId: 'phone-peer',
        patch: {
          definitionId: 'memeloop:general-assistant',
          isUserInitiated: true,
          title: 'Real runtime',
        },
        timestamp: 1,
      });
      const requests: PortableLlmRequest[] = [];
      let round = 0;
      const provider: ILLMProvider = {
        name: 'test-provider',
        async *chat(request): AsyncIterable<PortableLlmStreamPart> {
          await Promise.resolve();
          requests.push(request);
          round += 1;
          if (round % 2 === 1) {
            yield {
              type: 'tool-call',
              toolCallId: `read-${round}`,
              toolName: 'conversation_readMessages',
              input: { conversationId: 'real-runtime-conversation', tail: 1 },
            };
            yield { type: 'finish', finishReason: 'tool-calls' };
            return;
          }
          yield { type: 'text-delta', id: `answer-${round}`, text: `completed-${round}` };
          yield { type: 'finish', finishReason: 'stop' };
        },
      };
      let sequence = 0;
      const service = new MobileAgentLoopService(
        provider,
        'phone-peer',
        storage,
        namespace => `${namespace}:integration-${++sequence}`,
        { apiMode: 'chat-completions', modelId: 'test-model', wireModelId: 'test-model', providerId: provider.name },
      );

      const sent = await service.sendMessage('real-runtime-conversation', 'run a tool');
      if (sent.state !== 'completed') {
        throw new Error(`real_runtime_send_failed:${JSON.stringify({ requests, sent })}`);
      }
      expect(sent).toMatchObject({ state: 'completed' });
      expect(sent.runId).not.toBe('');
      expect(requests.slice(0, 2).some(request => JSON.stringify(request).includes('conversation_readMessages'))).toBe(true);

      const retried = await service.retryMessage('real-runtime-conversation', {
        retryTurnId: sent.turnId,
        newTurnId: 'real-runtime-replacement',
        requestId: 'real-runtime-retry-request',
      });
      expect(retried).toMatchObject({
        state: 'completed',
        turnId: 'real-runtime-replacement',
        requestId: 'real-runtime-retry-request',
      });
      expect(requests).toHaveLength(4);
      await expect(storage.getMessageById('real-runtime-conversation', sent.turnId)).resolves.toBeNull();
      await expect(storage.getMessageById('real-runtime-conversation', retried.turnId)).resolves.toMatchObject({
        content: 'run a tool',
        messageId: retried.turnId,
        role: 'user',
        turnId: retried.turnId,
      });
      await service.shutdown();
    } finally {
      if (originalCrypto) Object.defineProperty(globalThis, 'crypto', originalCrypto);
      else Reflect.deleteProperty(globalThis, 'crypto');
    }
  });
});
