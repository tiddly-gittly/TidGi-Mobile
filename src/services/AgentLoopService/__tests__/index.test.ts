let runtimeContext: {
  onTransientMessage?: (message: ChatMessage) => void;
  agentToolLoop?: unknown;
  imageTools?: { canGenerateImage: () => boolean; updateAvatar: unknown };
  modelProviderRegistry?: {
    getConfig: (providerId: string) => unknown;
    resolve: (providerId: string, modelId: string) => unknown;
  };
} | undefined;
let generatedMessage: ChatMessage | undefined;
const mockCancelAgent = jest.fn(() => Promise.resolve());
const mockDisposeRuntime = jest.fn(() => Promise.resolve());
const mockSuspendGoals = jest.fn(() => Promise.resolve());
const mockRestoreGoals = jest.fn(() => Promise.resolve());
const mockResolveCapabilities = jest.fn((..._arguments: unknown[]) => Promise.resolve({ goal: true }));
let goalOptions: { supportsGoal?: (input: { conversationId: string; definitionId: string }) => Promise<{ goal: boolean }> } | undefined;
const mockPauseGoal = jest.fn(() => Promise.resolve(null));
const mockCancelRun = jest.fn(() => Promise.resolve(true));
const mockGetRunStatus = jest.fn(() =>
  Promise.resolve({
    runId: 'run-1',
    state: 'completed',
  })
);
const mockSendMessage = jest.fn((input: {
  conversationId: string;
  message?: string;
  requestId: string;
  turnId: string;
  userMessage?: {
    attachments?: unknown;
    messageId: string;
    metadata?: unknown;
    parts?: unknown;
    turnId: string;
  };
}) => {
  if (generatedMessage) runtimeContext?.onTransientMessage?.(generatedMessage);
  return Promise.resolve({ runId: 'run-1', conversationId: input.conversationId, turnId: input.turnId, requestId: input.requestId, state: 'accepted' });
});
const mockRetryTurn = jest.fn((input: { conversationId: string; newTurnId: string; requestId: string }) =>
  Promise.resolve({
    handle: {
      runId: 'run-1',
      conversationId: input.conversationId,
      turnId: input.newTurnId,
      requestId: input.requestId,
      state: 'accepted',
    },
  })
);

jest.mock('ai', () => ({}), { virtual: true });
jest.mock('expo-sqlite', () => ({ openDatabaseAsync: jest.fn() }));
jest.mock('expo-file-system', () => ({
  Directory: jest.fn(),
  File: jest.fn(),
  Paths: { document: {} },
}));
jest.mock('expo-crypto', () => ({ randomUUID: () => 'secure-uuid' }));
jest.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: () => ({ remove: jest.fn() }) },
}));
jest.mock('memeloop/mobile', () => ({
  LatestModelRequests: jest.requireActual<typeof import('memeloop/mobile')>('memeloop/mobile').LatestModelRequests,
  conversationGetTool: jest.requireActual<typeof import('memeloop/mobile')>('memeloop/mobile').conversationGetTool,
  conversationUpdateTool: jest.requireActual<typeof import('memeloop/mobile')>('memeloop/mobile').conversationUpdateTool,
  createAttachmentImageToolHost: () => ({ canGenerateImage: () => false, updateAvatar: jest.fn() }),
  createConversationInboxCoordinator: () => ({
    deliverMention: jest.fn().mockResolvedValue(undefined),
    send: jest.fn(),
    readMessages: jest.fn(),
    freeze: jest.fn(),
    restore: jest.fn().mockResolvedValue(undefined),
    dispose: jest.fn(),
  }),
  resolveAgentLoopCapabilities: (...arguments_: unknown[]) => mockResolveCapabilities(...arguments_),
  GoalCoordinator: class {
    constructor(options: typeof goalOptions) {
      goalOptions = options;
    }
    dispose = jest.fn();
    suspend = mockSuspendGoals;
    restore = mockRestoreGoals;
    pauseConversation = mockPauseGoal;
  },
  agentRunErrorFromUnknown: (error: unknown) => ({
    code: 'UNKNOWN',
    message: error instanceof Error ? error.message : String(error),
    retryable: false,
  }),
  AgentRunFailure: class AgentRunFailure extends Error {},
  createMemeLoopRuntime: (context: typeof runtimeContext) => {
    runtimeContext = context;
    return {
      cancelAgent: mockCancelAgent,
      dispose: mockDisposeRuntime,
      cancelRun: mockCancelRun,
      getRunStatus: mockGetRunStatus,
      retryTurn: mockRetryTurn,
      sendMessage: mockSendMessage,
      subscribeToUpdates: () => () => undefined,
    };
  },
  getBuiltinPersona: (id: string) =>
    id === 'memeloop:general-assistant'
      ? {
        id: 'memeloop:general-assistant',
        name: 'General Assistant',
        description: 'General assistance',
        workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' },
        contributions: { prompts: [] },
        version: '1',
      }
      : undefined,
}));

import type { ChatMessage, ILLMProvider } from 'memeloop';

import type { MobileAgentStorage } from '../../AgentStorageService';
import { getActiveMobileAgentLoopService, getMobileAgentLoopService, MobileAgentLoopService, observeActiveMobileAgentMessages, shutdownMobileAgentLoopService } from '..';

function message(messageId: string, role: ChatMessage['role'], lamportClock: number): ChatMessage {
  return {
    messageId,
    turnId: role === 'user' ? messageId : 'submitted-user',
    conversationId: 'conversation',
    originNodeId: 'phone-peer-id',
    originSequence: lamportClock,
    timestamp: lamportClock,
    lamportClock,
    role,
    content: messageId,
    parts: [{ type: 'text', text: messageId }],
  };
}

function createStorage(): MobileAgentStorage {
  return {
    observeInactiveConversations: () => () => undefined,
    inbox: { listPending: jest.fn().mockResolvedValue([]) },
    listActive: jest.fn().mockResolvedValue([{ conversationId: 'conversation', runId: 'run-1', state: 'running' }]),
    getPendingConversationBranchReplacement: jest.fn().mockResolvedValue(null),
    getConversationMeta: jest.fn().mockResolvedValue({
      conversationId: 'conversation',
      definitionId: 'memeloop:general-assistant',
    }),
    getMessagePage: jest.fn().mockRejectedValue(new Error('runtime mock must not request a UI transcript snapshot')),
  } as unknown as MobileAgentStorage;
}

describe('MobileAgentLoopService', () => {
  afterEach(async () => {
    await shutdownMobileAgentLoopService();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockCancelRun.mockResolvedValue(true);
    mockGetRunStatus.mockResolvedValue({ runId: 'run-1', state: 'completed' });
    generatedMessage = undefined;
    runtimeContext = undefined;
  });

  it('pauses the goal and stops the affected conversation when a deletion is committed', async () => {
    const storage = createStorage();
    const unsubscribe = jest.fn();
    const observe = jest.spyOn(storage, 'observeInactiveConversations').mockReturnValue(unsubscribe);
    const service = new MobileAgentLoopService({} as ILLMProvider, 'phone-peer-id', storage);
    const [[onInactive]] = observe.mock.calls;
    onInactive('removed');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(mockPauseGoal).toHaveBeenCalledWith('removed');
    expect(mockCancelAgent).toHaveBeenCalledWith('removed');
    await service.shutdown();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('uses the same effective workflow query for Goal UI and local scheduling', async () => {
    const service = new MobileAgentLoopService({} as ILLMProvider, 'phone-peer-id', createStorage());
    const input = { conversationId: 'conversation', definitionId: 'selected' };
    mockResolveCapabilities.mockResolvedValueOnce({ goal: true }).mockResolvedValueOnce({ goal: false });
    expect(await service.supportsGoal(input)).toBe(true);
    expect(await goalOptions!.supportsGoal!(input)).toEqual({ goal: false });
    expect(mockResolveCapabilities).toHaveBeenNthCalledWith(1, runtimeContext, input);
    expect(mockResolveCapabilities).toHaveBeenNthCalledWith(2, runtimeContext, input);
  });

  it('requires the real DeviceNetwork PeerId and assembles one durable runtime', () => {
    expect(() => new MobileAgentLoopService({} as ILLMProvider, '', createStorage()))
      .toThrow('mobile_agent_local_peer_id_required');
    new MobileAgentLoopService({} as ILLMProvider, 'phone-peer-id', createStorage());
    expect(runtimeContext?.imageTools?.canGenerateImage()).toBe(false);
    expect(runtimeContext?.imageTools?.updateAvatar).toBeDefined();
    expect(runtimeContext?.agentToolLoop).toMatchObject({
      autoCompact: { recentTurnsToKeep: 32, maxTokens: 128_000 },
    });
  });

  it('resolves a logical model to its canonical wire model route', () => {
    const provider: ILLMProvider = { name: 'cpa', chat: jest.fn() };
    new MobileAgentLoopService(provider, 'phone-peer-id', createStorage(), namespace => namespace, {
      apiMode: 'responses',
      modelId: 'reasoning',
      wireModelId: 'vendor/reasoning-v7',
      providerId: 'cpa',
    });

    expect(runtimeContext?.modelProviderRegistry?.getConfig('cpa')).toEqual({
      name: 'cpa',
      providerId: 'cpa',
      models: [{ modelId: 'reasoning', wireModelId: 'vendor/reasoning-v7', apiMode: 'responses' }],
    });
    expect(runtimeContext?.modelProviderRegistry?.resolve('cpa', 'reasoning')).toMatchObject({
      providerId: 'cpa',
      modelId: 'reasoning',
      wireModelId: 'vendor/reasoning-v7',
      apiMode: 'responses',
    });
    expect(() => runtimeContext?.modelProviderRegistry?.resolve('cpa', 'vendor/reasoning-v7')).toThrow('mobile_agent_model_route_not_found');
  });

  it('reuses one process runtime for repeated view mounts with the same effective configuration', async () => {
    const factory = jest.fn(() =>
      new MobileAgentLoopService(
        {} as ILLMProvider,
        'phone-peer-id',
        createStorage(),
      )
    );
    const first = await getMobileAgentLoopService('test-configuration:singleton', factory);
    const second = await getMobileAgentLoopService('test-configuration:singleton', factory);

    expect(second).toBe(first);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(mockRestoreGoals).toHaveBeenCalledTimes(1);
  });

  it('reads the current process service after configuration replacement and shutdown', async () => {
    const create = () => new MobileAgentLoopService({} as ILLMProvider, 'phone-peer-id', createStorage());
    const lookup = getActiveMobileAgentLoopService;
    const first = await getMobileAgentLoopService('active-lookup:first', create);
    expect(lookup()).toBe(first);
    const second = await getMobileAgentLoopService('active-lookup:second', create);
    expect(second).not.toBe(first);
    expect(lookup()).toBe(second);
    await shutdownMobileAgentLoopService();
    expect(lookup()).toBeUndefined();
  });

  it('suspends the persisted goal before disposing the durable runtime', async () => {
    const service = new MobileAgentLoopService({} as ILLMProvider, 'phone-peer-id', createStorage());
    const ordering: string[] = [];
    mockSuspendGoals.mockImplementationOnce(() => {
      ordering.push('goals');
      return Promise.resolve();
    });
    mockDisposeRuntime.mockImplementationOnce(() => {
      ordering.push('runtime');
      return Promise.resolve();
    });
    await service.shutdown();
    expect(ordering).toEqual(['goals', 'runtime']);
  });

  it('pauses the current goal when the user stops the conversation', async () => {
    const service = new MobileAgentLoopService({} as ILLMProvider, 'phone-peer-id', createStorage());
    await service.cancel('conversation');
    expect(mockPauseGoal).toHaveBeenCalledWith('conversation');
    expect(mockCancelRun).toHaveBeenCalledWith('run-1');
    expect(mockCancelAgent).not.toHaveBeenCalled();
  });

  it('acknowledges simultaneous requests by handle, stops the running turn only and retains queued work until shutdown', async () => {
    const storage = createStorage();
    const service = new MobileAgentLoopService({} as ILLMProvider, 'phone-peer-id', storage);
    mockGetRunStatus.mockResolvedValue({ runId: 'run-1', state: 'running' });
    for (const runId of ['run-1', 'run-2']) {
      mockSendMessage.mockImplementationOnce(input => Promise.resolve({ ...input, state: 'accepted', runId }));
    }
    const start = (turnId: string, sendMode: string, onAccepted: () => void) =>
      service.executePreparedMessage({ conversationId: 'conversation', definitionId: 'assistant', message: turnId, requestId: turnId, turnId, sendMode }, undefined, onAccepted);
    const accepted = jest.fn();
    const first = start('first', 'supplement', accepted);
    const second = start('second', 'queue', accepted);
    while (accepted.mock.calls.length < 2) await Promise.resolve();
    expect(mockSendMessage).toHaveBeenNthCalledWith(2, expect.objectContaining({ sendMode: 'queue' }));
    expect(mockCancelRun).not.toHaveBeenCalled();
    expect(mockCancelAgent).not.toHaveBeenCalled();
    await service.cancel('conversation');
    mockGetRunStatus.mockResolvedValueOnce({ runId: 'run-1', state: 'cancelled' });
    await first;
    expect(mockCancelRun.mock.calls).toEqual([['run-1']]);
    await service.shutdown();
    await second;
    expect(mockCancelRun.mock.calls).toEqual([['run-1'], ['run-2']]);
  });

  it('emits only a turn delta even when the durable store represents a 100k-message conversation', async () => {
    const storage = createStorage();
    const submittedUser = message('submitted-user', 'user', 100_001);
    generatedMessage = message('generated-assistant', 'assistant', 100_002);
    const service = new MobileAgentLoopService({} as ILLMProvider, 'phone-peer-id', storage, namespace => `${namespace}:secure`);
    const bridge = jest.fn();
    service.onMessage('conversation', bridge);

    const result = await service.sendMessage('conversation', submittedUser.content, submittedUser);

    expect(result).toMatchObject({ messages: [generatedMessage], state: 'completed' });
    expect(bridge).toHaveBeenCalledTimes(1);
    expect(bridge).toHaveBeenCalledWith(generatedMessage);
    const getMessagePageMock = (storage as unknown as { getMessagePage: jest.Mock }).getMessagePage;
    expect(getMessagePageMock).not.toHaveBeenCalled();
    const sendCall = mockSendMessage.mock.calls.at(-1)?.[0] as unknown as Record<string, unknown>;
    expect(sendCall).toMatchObject({
      conversationId: 'conversation',
      requestId: 'mobile-agent-request:secure',
      requestPeerId: 'phone-peer-id',
      turnId: 'submitted-user',
    });
  });

  it('passes only durable turn identity to Core atomic retry', async () => {
    const service = new MobileAgentLoopService(
      {} as ILLMProvider,
      'phone-peer-id',
      createStorage(),
      namespace => `${namespace}:secure`,
    );

    await service.retryMessage('conversation', {
      newTurnId: 'replacement-turn',
      requestId: 'retry-request',
      retryTurnId: 'original-turn',
    });

    const retryCall = mockRetryTurn.mock.calls.at(-1)?.[0] as unknown as Record<string, unknown>;
    expect(retryCall).toMatchObject({
      conversationId: 'conversation',
      newTurnId: 'replacement-turn',
      requestId: 'retry-request',
      requestPeerId: 'phone-peer-id',
      turnId: 'original-turn',
    });
    expect(retryCall).not.toHaveProperty('message');
    expect(retryCall).not.toHaveProperty('userMessage');
  });

  it('preserves coordinator-prepared request and turn IDs through the local runtime port', async () => {
    const service = new MobileAgentLoopService(
      {} as ILLMProvider,
      'phone-peer-id',
      createStorage(),
    );

    await service.executePreparedMessage({
      attachment: {
        contentHash: `sha256:${'a'.repeat(64)}`,
        filename: 'context.txt',
        mimeType: 'text/plain',
        size: 7,
      },
      conversationId: 'conversation',
      definitionId: 'memeloop:general-assistant',
      message: 'prepared message',
      requestId: 'prepared-request',
      turnId: 'prepared-turn',
      wikiTiddlers: [{ tiddlerTitle: 'Project', workspaceName: 'Game' }],
    });

    expect(mockSendMessage.mock.calls.at(-1)?.[0]).toMatchObject({
      conversationId: 'conversation',
      message: 'prepared message',
      requestId: 'prepared-request',
      turnId: 'prepared-turn',
      userMessage: {
        attachments: [{
          contentHash: `sha256:${'a'.repeat(64)}`,
          filename: 'context.txt',
          mimeType: 'text/plain',
          size: 7,
        }],
        messageId: 'prepared-turn',
        metadata: { wikiTiddlers: [{ tiddlerTitle: 'Project', workspaceName: 'Game' }] },
        parts: [
          { text: 'prepared message', type: 'text' },
          {
            attachment: {
              contentHash: `sha256:${'a'.repeat(64)}`,
              filename: 'context.txt',
              mimeType: 'text/plain',
              size: 7,
            },
            type: 'attachment',
          },
        ],
        turnId: 'prepared-turn',
      },
    });
  });

  it('uses staged canonical branch payload only for its matching replacement turn', async () => {
    const storage = createStorage();
    const attachment = { contentHash: `sha256:${'a'.repeat(64)}`, filename: 'source.txt', mimeType: 'text/plain', size: 7 };
    const pending = {
      messageId: 'branch-turn',
      turnId: 'branch-turn',
      content: 'edited',
      parts: [{ type: 'text' as const, text: 'edited' }, { type: 'attachment' as const, attachment }],
      attachments: [attachment],
      metadata: { memeloopBranch: { rootConversationId: 'original', rootMessageId: 'source', variantConversationId: 'branch', variantMessageId: 'branch-turn' } },
    };
    jest.spyOn(storage, 'getPendingConversationBranchReplacement').mockResolvedValue(pending);
    const service = new MobileAgentLoopService({} as ILLMProvider, 'phone-peer-id', storage);
    const input = {
      conversationId: 'branch',
      definitionId: 'memeloop:general-assistant',
      message: 'edited',
      requestId: 'fork-request',
      turnId: 'branch-turn',
    };
    await service.executePreparedMessage(input);
    expect(mockSendMessage.mock.calls.at(-1)?.[0].userMessage).toMatchObject(pending);
    await expect(service.executePreparedMessage({ ...input, message: 'different' })).rejects.toThrow('conversation_branch_replacement_mismatch');
    await service.executePreparedMessage({ ...input, requestId: 'later', turnId: 'later-turn', message: 'follow-up' });
    expect(mockSendMessage.mock.calls.at(-1)?.[0].userMessage).not.toHaveProperty('metadata.memeloopBranch');
  });

  it('bridges transient messages only from the active process runtime', async () => {
    generatedMessage = message('generated-assistant', 'assistant', 2);
    const active = await getMobileAgentLoopService(
      'test-configuration:active-transient-observer',
      () => new MobileAgentLoopService({} as ILLMProvider, 'phone-peer-id', createStorage()),
    );
    const observer = jest.fn();
    const unsubscribe = observeActiveMobileAgentMessages('conversation', observer);

    await active.sendMessage('conversation', 'hello', message('submitted-user', 'user', 1));

    expect(observer).toHaveBeenCalledTimes(1);
    expect(observer).toHaveBeenCalledWith(generatedMessage);
    unsubscribe();
  });

  it('deduplicates cancellation when the caller abort and coordinator cancel race', async () => {
    mockGetRunStatus.mockResolvedValue({ runId: 'run-1', state: 'running' });
    const service = new MobileAgentLoopService({} as ILLMProvider, 'phone-peer-id', createStorage());
    const controller = new AbortController();
    const pending = service.sendMessage('conversation', 'hello', message('submitted-user', 'user', 1), controller.signal);
    while (mockGetRunStatus.mock.calls.length === 0) await Promise.resolve();

    controller.abort(new Error('test-cancel'));
    await service.cancel('conversation');
    await pending;

    expect(mockCancelRun).toHaveBeenCalledTimes(1);
    expect(mockCancelRun).toHaveBeenCalledWith('run-1');
  });

  it('fails shutdown closed and keeps a run observable when cancellation rejects', async () => {
    mockGetRunStatus.mockResolvedValue({ runId: 'run-1', state: 'running' });
    mockCancelRun
      .mockRejectedValueOnce(new Error('cancel transport unavailable'))
      .mockResolvedValue(true);
    const service = new MobileAgentLoopService({} as ILLMProvider, 'phone-peer-id', createStorage());
    const pending = service.sendMessage('conversation', 'hello', message('submitted-user', 'user', 1));
    while (mockGetRunStatus.mock.calls.length === 0) await Promise.resolve();

    await expect(service.shutdown()).rejects.toMatchObject({
      message: 'mobile_agent_shutdown_cancel_failed',
      name: 'AggregateError',
    });
    await expect(pending).resolves.toMatchObject({ state: 'failed' });

    // The failed shutdown did not discard the active run: a later cancellation retries it.
    await expect(service.cancel('conversation')).resolves.toBeUndefined();
    expect(mockCancelRun).toHaveBeenCalledTimes(2);
    await expect(service.shutdown()).resolves.toBeUndefined();
  });

  it('detaches polling without withdrawing an accepted outbox entry on reconfiguration', async () => {
    const service = new MobileAgentLoopService({} as ILLMProvider, 'phone-peer-id', createStorage());
    mockGetRunStatus.mockResolvedValue({ runId: 'run-1', state: 'accepted' });
    const pending = service.sendMessage('conversation', 'waiting', message('queued', 'user', 2), undefined, 'queue');
    while (mockGetRunStatus.mock.calls.length === 0) await Promise.resolve();
    await service.shutdown();
    await pending;
    expect(mockCancelRun).not.toHaveBeenCalled();
    expect(mockDisposeRuntime).toHaveBeenCalledTimes(1);
  });

  it('serializes replacement and caller abort against one in-flight cancellation', async () => {
    mockGetRunStatus.mockResolvedValue({ runId: 'run-1', state: 'running' });
    let releaseCancellation!: () => void;
    mockCancelRun.mockReturnValueOnce(
      new Promise<boolean>(resolve => {
        releaseCancellation = () => {
          resolve(true);
        };
      }),
    );
    const first = await getMobileAgentLoopService(
      'test-configuration:replacement-source',
      () => new MobileAgentLoopService({} as ILLMProvider, 'phone-peer-id', createStorage()),
    );
    const callerAbort = new AbortController();
    const pending = first.sendMessage('conversation', 'hello', message('submitted-user', 'user', 1), callerAbort.signal);
    while (mockGetRunStatus.mock.calls.length === 0) await Promise.resolve();

    const factory = jest.fn(() => new MobileAgentLoopService({} as ILLMProvider, 'phone-peer-id', createStorage()));
    const replacement = getMobileAgentLoopService('test-configuration:replacement-target', factory);
    callerAbort.abort(new Error('caller aborted while replacing runtime'));
    await Promise.resolve();
    expect(factory).not.toHaveBeenCalled();
    expect(mockCancelRun).toHaveBeenCalledTimes(1);

    releaseCancellation();
    const second = await replacement;
    await expect(pending).resolves.toMatchObject({ state: 'failed' });
    expect(second).not.toBe(first);
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it('isolates a failing observer from every other observer', async () => {
    const warning = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    generatedMessage = message('generated-assistant', 'assistant', 2);
    const service = new MobileAgentLoopService({} as ILLMProvider, 'phone-peer-id', createStorage());
    const healthy = jest.fn();
    service.onMessage('conversation', () => {
      throw new Error('closed renderer');
    });
    service.onMessage('conversation', healthy);

    await service.sendMessage('conversation', 'hello', message('submitted-user', 'user', 1));

    expect(healthy).toHaveBeenCalledWith(generatedMessage);
    expect(warning).toHaveBeenCalledTimes(1);
    warning.mockRestore();
  });
});
