import { AGENT_DEVICE_RPC_METHODS, createAgentDeviceRpcClient } from 'memeloop/mobile';
import { createHash } from 'node:crypto';

import type { MobileAgentLoopService } from '../../../services/AgentLoopService';
import type { MobileAgentStorage } from '../../../services/AgentStorageService';
import { type MobileAgentDeviceRpcClient, MobileRemoteExecutionAdapter } from '../remoteExecutionAdapter';

function durableIds(): () => string {
  let sequence = 0;
  return () => `mobile-test-${++sequence}`;
}

function source(bytes: Uint8Array) {
  return {
    kind: 'source' as const,
    filename: 'context.bin',
    mimeType: 'application/octet-stream',
    totalBytes: bytes.byteLength,
    readChunk: jest.fn((offset: number, maxBytes: number) => Promise.resolve(bytes.slice(offset, offset + maxBytes))),
  };
}

describe('mobile run lifetime', () => {
  function setup(target: 'remote' | 'local') {
    const cancel = jest.fn(() => Promise.resolve());
    const admitted = Promise.withResolvers<{ runId: string }>();
    const submit = jest.fn((_request: unknown, _options: { signal: AbortSignal }) => admitted.promise);
    const getRunStatus = jest.fn().mockResolvedValue({ status: { state: 'running' } });
    const localContinue = jest.fn(async (_id: string, _request: string, signal: AbortSignal, _model: unknown, accepted: () => void) => {
      const handle = await admitted.promise;
      signal.throwIfAborted();
      accepted();
      await new Promise<void>(resolve => {
        setTimeout(resolve, 720_000);
      });
      signal.throwIfAborted();
      return handle;
    });
    const adapter = new MobileRemoteExecutionAdapter({
      createId: durableIds(),
      localPeerId: 'phone',
      createRemoteClient: () => ({ continueConversation: submit, retryTurn: submit, cancel, getRunStatus }) as unknown as MobileAgentDeviceRpcClient,
      getActiveLocalLoopService: () => undefined,
      getLocalLoopService: () =>
        Promise.resolve({
          continueConversation: localContinue,
          retryMessage: (id: string, options: { requestId: string }, signal: AbortSignal, accepted: () => void) =>
            localContinue(id, options.requestId, signal, undefined, accepted),
        } as unknown as MobileAgentLoopService),
      syncConversation: () => Promise.resolve(),
      storage: {
        getConversationMeta: () => Promise.resolve({ definitionId: 'profile' }),
        getMessagePage: () => Promise.resolve({ reset: false, items: [{ turnId: 'tail', role: 'tool' }] }),
      } as unknown as MobileAgentStorage,
    });
    adapter.switchTarget('chat', target === 'remote' ? { kind: 'remote', peerId: 'desktop' } : { kind: 'local' });
    return { adapter, submit, admitted, getRunStatus, cancel, localContinue };
  }

  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it.each(['local', 'remote'] as const)('keeps a %s continuation alive across a screen change and a long tool turn', async target => {
    const { adapter, admitted, getRunStatus, cancel, localContinue } = setup(target);
    const view = new AbortController();
    admitted.resolve({ runId: 'current' });
    const result = adapter.continueConversation('chat', 'continue', view.signal);
    const finished = expect(result).resolves.toBeUndefined();
    await jest.advanceTimersByTimeAsync(0);
    view.abort();
    await jest.advanceTimersByTimeAsync(719_500);
    expect(adapter.getSnapshot('chat').status).toBe('running');
    if (target === 'local') expect(localContinue.mock.calls[0][2].aborted).toBe(false);
    else expect(getRunStatus.mock.calls.length).toBeGreaterThan(1);
    getRunStatus.mockResolvedValue({ status: { state: 'completed' } });
    await jest.advanceTimersByTimeAsync(500);
    await finished;
    expect(cancel).not.toHaveBeenCalled();
    await adapter.dispose();
  });

  it.each(['continue', 'retry'])('stops a remote %s whose durable admission arrives late', async action => {
    const { adapter, submit, admitted, getRunStatus, cancel } = setup('remote');
    getRunStatus.mockResolvedValue({ status: { state: 'completed' } });
    const result = action === 'continue'
      ? adapter.continueConversation('chat', 'continue')
      : adapter.retry({ conversationId: 'chat', requestId: 'retry', turnId: 'tail', newTurnId: 'new' });
    const rejected = expect(result).rejects.toMatchObject({ code: 'CANCELLED' });
    await jest.advanceTimersByTimeAsync(0);
    expect(submit).toHaveBeenCalledTimes(1);
    await adapter.cancel('chat');
    expect(submit.mock.calls[0][1].signal.aborted).toBe(false);
    admitted.resolve({ runId: 'late' });
    await rejected;
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith({ runId: 'late' });
    expect(getRunStatus).not.toHaveBeenCalled();
    await adapter.dispose();
  });

  it.each(['continue', 'retry'])('forwards Stop to a local %s during admission', async action => {
    const { adapter, admitted, localContinue } = setup('local');
    const result = action === 'continue'
      ? adapter.continueConversation('chat', 'continue')
      : adapter.retry({ conversationId: 'chat', requestId: 'retry', turnId: 'tail', newTurnId: 'new' });
    const rejected = expect(result).rejects.toMatchObject({ code: 'CANCELLED' });
    await jest.advanceTimersByTimeAsync(0);
    await adapter.cancel('chat');
    expect(localContinue.mock.calls[0][2].aborted).toBe(true);
    admitted.resolve({ runId: 'late' });
    await rejected;
    await adapter.dispose();
  });

  it('releases an explicitly stopped remote run even if an in-flight status read ignores abort', async () => {
    const { adapter, admitted, getRunStatus, cancel } = setup('remote');
    const read = Promise.withResolvers<{ status: { state: string } }>();
    getRunStatus.mockReturnValueOnce(read.promise);
    admitted.resolve({ runId: 'current' });
    const result = adapter.continueConversation('chat', 'continue');
    const settled = jest.fn();
    void result.then(settled, settled);
    await jest.advanceTimersByTimeAsync(0);
    expect(getRunStatus).toHaveBeenCalledTimes(1);
    await adapter.cancel('chat');
    await jest.advanceTimersByTimeAsync(0);
    expect(cancel).toHaveBeenCalledWith({ runId: 'current' });
    expect(settled).toHaveBeenCalledTimes(1);
    read.resolve({ status: { state: 'running' } });
    await jest.advanceTimersByTimeAsync(1_000);
    expect(getRunStatus).toHaveBeenCalledTimes(1);
    await adapter.dispose();
  });
});

describe('MobileRemoteExecutionAdapter attachment routing', () => {
  const shared = { ownerPeerId: 'key-holder', providerId: 'account', modelId: 'model', parameters: { temperature: 0.3 } };
  it('continues the canonical tail on the selected remote host independently of an older visible page', async () => {
    const methods: string[] = [];
    const client = createAgentDeviceRpcClient({
      peerId: 'mac-peer',
      createRequestId: durableIds(),
      sendRpc: (_peer, method, request) => {
        methods.push(method);
        if (method === AGENT_DEVICE_RPC_METHODS.continueConversation) {
          expect(request).toEqual({ conversationId: 'custom-main', requestId: 'continue-request', modelConfig: shared });
          return Promise.resolve({ ok: true, state: 'accepted', runId: 'continued-run', conversationId: 'custom-main', requestId: 'continue-request', turnId: 'existing-turn' });
        }
        if (method === AGENT_DEVICE_RPC_METHODS.getRunStatus) {
          return Promise.resolve({
            status: {
              state: 'completed',
              runId: 'continued-run',
              conversationId: 'custom-main',
              requestId: 'continue-request',
              turnId: 'existing-turn',
              definitionId: 'personal-mjs',
              requestPeerId: 'phone-peer',
              payloadDigest: 'digest',
              acceptedAt: 1,
              updatedAt: 2,
            },
          });
        }
        throw new Error('unexpected method ' + method);
      },
    });
    const syncConversation = jest.fn(() => Promise.resolve());
    const local = jest.fn();
    const getMessagePage = jest.fn(() => Promise.resolve({ reset: false, items: [{ turnId: 'existing-turn', role: 'tool' }] }));
    const adapter = new MobileRemoteExecutionAdapter({
      createId: durableIds(),
      localPeerId: 'phone-peer',
      createRemoteClient: () => client,
      getActiveLocalLoopService: () => undefined,
      getLocalLoopService: local,
      syncConversation,
      storage: {
        getConversationMeta: () => Promise.resolve({ definitionId: 'personal-mjs', instanceDelta: { modelConfig: shared } }),
        getMessagePage,
      } as unknown as MobileAgentStorage,
    });
    adapter.switchTarget('custom-main', { kind: 'remote', peerId: 'mac-peer' });
    try {
      await adapter.continueConversation('custom-main', 'continue-request');
      expect(methods).toEqual([AGENT_DEVICE_RPC_METHODS.continueConversation, AGENT_DEVICE_RPC_METHODS.getRunStatus]);
      expect(getMessagePage).toHaveBeenCalledWith('custom-main', { limit: 1, direction: 'backward', maxBytes: 256 * 1024 });
      expect(adapter.getSnapshot('custom-main').provenance?.turnId).toBe('existing-turn');
      expect(syncConversation).toHaveBeenCalledWith('mac-peer', 'custom-main', expect.any(AbortSignal));
      expect(local).not.toHaveBeenCalled();
    } finally {
      await adapter.dispose();
    }
  });
  it('uses the canonical tail on the local target without creating a new user turn', async () => {
    const continueConversation = jest.fn(() => Promise.resolve({ runId: 'local-continued' }));
    const getMessagePage = jest.fn(() => Promise.resolve({ reset: false, items: [{ turnId: 'actual-tail', role: 'assistant' }] }));
    const createRemoteClient = jest.fn();
    const adapter = new MobileRemoteExecutionAdapter({
      createId: durableIds(),
      localPeerId: 'phone-peer',
      createRemoteClient,
      getActiveLocalLoopService: () => undefined,
      getLocalLoopService: () => Promise.resolve({ continueConversation } as unknown as MobileAgentLoopService),
      syncConversation: jest.fn(() => Promise.resolve()),
      storage: { getConversationMeta: () => Promise.resolve({ definitionId: 'personal-mjs' }), getMessagePage } as unknown as MobileAgentStorage,
    });
    adapter.switchTarget('local-history', { kind: 'local' });
    try {
      await adapter.continueConversation('local-history', 'continue-local');
      expect(getMessagePage).toHaveBeenCalledWith('local-history', { limit: 1, direction: 'backward', maxBytes: 256 * 1024 });
      expect(adapter.getSnapshot('local-history').provenance?.turnId).toBe('actual-tail');
      expect(continueConversation).toHaveBeenCalledWith('local-history', 'continue-local', expect.any(AbortSignal), undefined, expect.any(Function));
      expect(createRemoteClient).not.toHaveBeenCalled();
    } finally {
      await adapter.dispose();
    }
  });
  it.each(['execute', 'continue', 'retry', 'delete', 'cancel', 'branch'] as const)('retains the selected target generation while %s loads canonical metadata', async action => {
    let release!: (metadata: { definitionId: string }) => void;
    const getConversationMeta = jest.fn(() =>
      new Promise<{ definitionId: string }>(resolve => {
        release = resolve;
      })
    );
    const createRemoteClient = jest.fn();
    const syncConversation = jest.fn();
    const adapter = new MobileRemoteExecutionAdapter({
      createId: durableIds(),
      createRemoteClient,
      getActiveLocalLoopService: () => undefined,
      getLocalLoopService: jest.fn(),
      localPeerId: 'phone-peer',
      storage: { getConversationMeta } as unknown as MobileAgentStorage,
      syncConversation,
    });
    adapter.switchTarget('custom-main', { kind: 'remote', peerId: 'host-a' });
    const operations = {
      execute: () => adapter.execute('custom-main', 'Run this'),
      continue: () => adapter.continueConversation('custom-main', 'continue-request'),
      retry: () => adapter.retry({ conversationId: 'custom-main', turnId: 'old', newTurnId: 'new', requestId: 'retry' }),
      delete: () => adapter.delete({ conversationId: 'custom-main', turnId: 'old', requestId: 'delete' }),
      cancel: () => adapter.cancel('custom-main'),
      branch: () =>
        adapter.executeBranch({
          conversationId: 'source',
          targetConversationId: 'custom-main',
          messageId: 'old',
          sourceRevision: 'r1',
          requestId: 'branch',
          replacementMessageId: 'replacement',
          text: 'Edited',
        }),
    };
    const pending = operations[action]();
    const rejected = expect(pending).rejects.toMatchObject({ code: 'STALE_OPERATION' });
    adapter.switchTarget('custom-main', { kind: 'remote', peerId: 'host-b' });
    release({ definitionId: 'personal-mjs' });
    await rejected;
    expect(createRemoteClient).not.toHaveBeenCalled();
    expect(syncConversation).not.toHaveBeenCalled();
    expect(adapter.getSnapshot('custom-main')).toMatchObject({ target: { kind: 'remote', peerId: 'host-b' }, status: 'idle' });
    await adapter.dispose();
  });

  it('stops a branch dispatch when the target changes during its initial synchronization', async () => {
    let release!: () => void;
    let started!: () => void;
    const synchronizing = new Promise<void>(resolve => {
      started = resolve;
    });
    const syncConversation = jest.fn(() =>
      new Promise<void>(resolve => {
        release = resolve;
        started();
      })
    );
    const createRemoteClient = jest.fn();
    const adapter = new MobileRemoteExecutionAdapter({
      createId: durableIds(),
      createRemoteClient,
      getActiveLocalLoopService: () => undefined,
      getLocalLoopService: jest.fn(),
      localPeerId: 'phone-peer',
      storage: { getConversationMeta: () => Promise.resolve({ definitionId: 'personal-mjs' }) } as unknown as MobileAgentStorage,
      syncConversation,
    });
    adapter.switchTarget('custom-main', { kind: 'remote', peerId: 'host-a' });
    const pending = adapter.executeBranch({
      conversationId: 'source',
      targetConversationId: 'custom-main',
      messageId: 'old',
      sourceRevision: 'r1',
      requestId: 'branch',
      replacementMessageId: 'replacement',
      text: 'Edited',
    });
    const rejected = expect(pending).rejects.toMatchObject({ code: 'STALE_OPERATION' });
    await synchronizing;
    adapter.switchTarget('custom-main', { kind: 'remote', peerId: 'host-b' });
    release();
    await rejected;
    expect(createRemoteClient).not.toHaveBeenCalled();
    expect(adapter.getSnapshot('custom-main').target).toEqual({ kind: 'remote', peerId: 'host-b' });
    await adapter.dispose();
  });

  it.each(['preparing', 'submitted'] as const)('stops a %s remote send without acknowledging the draft', async phase => {
    let resume!: () => void;
    let pause!: () => void;
    const paused = new Promise<void>(resolve => {
      pause = resolve;
    });
    const gate = new Promise<void>(resolve => {
      resume = resolve;
    });
    const runTurn = jest.fn(async () => {
      pause();
      await gate;
      return { runId: 'late-run' };
    });
    const cancel = jest.fn(() => Promise.resolve());
    const adapter = new MobileRemoteExecutionAdapter({
      createId: durableIds(),
      createRemoteClient: () => ({ runTurn, cancel }) as unknown as MobileAgentDeviceRpcClient,
      getActiveLocalLoopService: () => undefined,
      getLocalLoopService: jest.fn(),
      localPeerId: 'phone-peer',
      storage: {
        getConversationMeta: () => Promise.resolve({ definitionId: 'personal-mjs' }),
        getPendingConversationBranchReplacement: async () => {
          if (phase === 'preparing') {
            pause();
            await gate;
          }
          return null;
        },
      } as unknown as MobileAgentStorage,
      syncConversation: () => Promise.resolve(),
    });
    adapter.switchTarget('conversation', { kind: 'remote', peerId: 'mwc' });
    const accepted = jest.fn();
    const result = adapter.execute('conversation', 'message', undefined, undefined, undefined, undefined, accepted);
    const rejected = expect(result).rejects.toMatchObject({ code: 'CANCELLED' });
    await paused;
    await adapter.cancel('conversation');
    resume();
    await rejected;
    expect(accepted).not.toHaveBeenCalled();
    if (phase === 'preparing') {
      expect(runTurn).not.toHaveBeenCalled();
      expect(cancel).not.toHaveBeenCalled();
    } else {
      expect(cancel).toHaveBeenCalledWith({ runId: 'late-run' });
    }
    await adapter.dispose();
  });

  it('runs a synchronized custom definition through the real RPC client and preserves its conversation identity', async () => {
    let run: { requestId: string; turnId: string; definitionId: string; conversationId: string } | undefined;
    const sendRpc = jest.fn((_peer: string, method: string, parameters: unknown) => {
      if (method === AGENT_DEVICE_RPC_METHODS.runTurn) {
        run = parameters as NonNullable<typeof run>;
        return Promise.resolve({ ok: true, runId: 'custom-run', requestId: run.requestId, turnId: run.turnId, conversationId: run.conversationId, state: 'accepted' });
      }
      if (method === AGENT_DEVICE_RPC_METHODS.getRunStatus) {
        return Promise.resolve({
          status: {
            requestId: run?.requestId,
            turnId: run?.turnId,
            definitionId: run?.definitionId,
            conversationId: run?.conversationId,
            runId: 'custom-run',
            requestPeerId: 'phone-peer',
            payloadDigest: 'digest',
            state: 'completed',
            acceptedAt: 1,
            updatedAt: 2,
          },
        });
      }
      throw new Error(`unexpected method ${method}`);
    });
    const client = createAgentDeviceRpcClient({ peerId: 'mac-peer', createRequestId: durableIds(), sendRpc });
    const localDefault = { ...shared, ownerPeerId: 'phone-peer' };
    const appendLocalEvent = jest.fn();
    const syncConversation = jest.fn(() => Promise.resolve());
    const adapter = new MobileRemoteExecutionAdapter({
      createId: durableIds(),
      createRemoteClient: () => client,
      getDefaultModel: () => Promise.resolve(localDefault),
      getActiveLocalLoopService: () => undefined,
      getLocalLoopService: jest.fn(),
      localPeerId: 'phone-peer',
      storage: {
        appendLocalEvent,
        getConversationMeta: jest.fn(() => Promise.resolve({ definitionId: 'personal-mjs' })),
        getPendingConversationBranchReplacement: jest.fn(() => Promise.resolve(null)),
      } as unknown as MobileAgentStorage,
      syncConversation,
    });
    adapter.switchTarget('custom-main', { kind: 'remote', peerId: 'mac-peer' });
    const accepted = jest.fn();
    await adapter.execute('custom-main', 'Continue the saved script', undefined, undefined, undefined, 'custom', accepted);
    expect(accepted).toHaveBeenCalledTimes(1);
    expect(run).toMatchObject({ modelConfig: localDefault });
    expect(appendLocalEvent).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: 'custom-main',
      patch: { instanceDelta: { modelConfig: localDefault } },
    }));
    expect(appendLocalEvent.mock.invocationCallOrder[0]).toBeLessThan(syncConversation.mock.invocationCallOrder[0]);
    expect(run).toMatchObject({ definitionId: 'personal-mjs', conversationId: 'custom-main', message: 'Continue the saved script', sendMode: 'custom' });
    expect(adapter.getSnapshot('custom-main').provenance?.definitionId).toBe('personal-mjs');
    expect(syncConversation).toHaveBeenCalledWith('mac-peer', 'custom-main', expect.any(AbortSignal));
    expect(syncConversation.mock.invocationCallOrder[0]).toBeLessThan(sendRpc.mock.invocationCallOrder[0]);
    await adapter.dispose();
  });

  it('uses canonical custom identity for retry, delete and cancellation even when the caller supplies an old definition', async () => {
    const retryTurn = jest.fn(() =>
      Promise.resolve({
        ok: true,
        requestId: 'retry-request',
        conversationId: 'custom-main',
        runId: 'retry-run',
        turnId: 'old-turn',
        newTurnId: 'replacement',
      })
    );
    const deleteTurn = jest.fn(() => Promise.resolve({ ok: true, requestId: 'delete-request', conversationId: 'custom-main', turnId: 'old-turn' }));
    const client = {
      retryTurn,
      deleteTurn,
      getRunStatus: jest.fn(() => Promise.resolve({ status: { state: 'completed' as const } })),
    } as unknown as MobileAgentDeviceRpcClient;
    const adapter = new MobileRemoteExecutionAdapter({
      createId: durableIds(),
      createRemoteClient: () => client,
      getActiveLocalLoopService: () => undefined,
      getLocalLoopService: jest.fn(),
      localPeerId: 'phone-peer',
      storage: { getConversationMeta: jest.fn(() => Promise.resolve({ definitionId: 'personal-mjs', instanceDelta: { modelConfig: shared } })) } as unknown as MobileAgentStorage,
      syncConversation: jest.fn(() => Promise.resolve()),
    });
    adapter.switchTarget('custom-main', { kind: 'remote', peerId: 'mac-peer' });
    await adapter.retry({ conversationId: 'custom-main', turnId: 'old-turn', newTurnId: 'replacement', requestId: 'retry-request', definitionId: 'old-default' });
    expect(retryTurn).toHaveBeenCalledWith(expect.objectContaining({ definitionId: 'personal-mjs', modelConfig: shared }), expect.anything());
    await adapter.delete({ conversationId: 'custom-main', turnId: 'old-turn', requestId: 'delete-request' });
    expect(adapter.getSnapshot('custom-main').provenance?.definitionId).toBe('personal-mjs');
    await adapter.cancel('custom-main');
    expect(adapter.getSnapshot('custom-main').provenance?.definitionId).toBe('personal-mjs');
    await adapter.dispose();
  });

  it('syncs a fork before sending its stable replacement and preserved parts', async () => {
    const order: string[] = [];
    const replacement = {
      messageId: 'replacement',
      turnId: 'replacement',
      originNodeId: 'phone-peer',
      timestamp: 1,
      role: 'user' as const,
      content: 'edited',
      parts: [{ type: 'text' as const, text: 'edited' }],
    };
    const runTurn = jest.fn((_request: unknown) => {
      order.push('send');
      return Promise.resolve({ runId: 'branch-run' });
    });
    const client = {
      runTurn,
      getRunStatus: jest.fn(() => Promise.resolve({ status: { state: 'completed' as const } })),
    } as unknown as MobileAgentDeviceRpcClient;
    const adapter = new MobileRemoteExecutionAdapter({
      createId: durableIds(),
      createRemoteClient: () => client,
      getActiveLocalLoopService: () => undefined,
      getLocalLoopService: jest.fn(),
      localPeerId: 'phone-peer',
      storage: {
        getConversationMeta: jest.fn(() => Promise.resolve({ definitionId: 'definition' })),
        getPendingConversationBranchReplacement: jest.fn(() => Promise.resolve(replacement)),
      } as unknown as MobileAgentStorage,
      syncConversation: jest.fn(() => {
        order.push('sync');
        return Promise.resolve();
      }),
    });
    adapter.switchTarget('branch', { kind: 'remote', peerId: 'desktop-peer' });
    await adapter.executeBranch({
      conversationId: 'source',
      targetConversationId: 'branch',
      messageId: 'original',
      sourceRevision: 'source-revision',
      replacementMessageId: 'replacement',
      requestId: 'stable-request',
      text: 'edited',
    });
    expect(order).toEqual(['sync', 'send', 'sync']);
    expect(runTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'branch',
        requestId: 'stable-request',
        turnId: 'replacement',
        userMessage: { role: 'user', content: 'edited', parts: replacement.parts },
      }),
    );
    await adapter.dispose();
  });

  it('stages a local source in bounded chunks and preserves attachment/wiki provenance', async () => {
    const bytes = Uint8Array.from({ length: 700 * 1024 }, (_, index) => index % 251);
    const attachment = source(bytes);
    const contentHash = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const writeAttachmentUploadChunk = jest.fn(
      (_request: { byteLength: number; offset: number }, _context: unknown) => Promise.resolve({ ok: true }),
    );
    const executePreparedMessage = jest.fn(() =>
      Promise.resolve({
        messages: [],
        requestId: 'request',
        runId: 'local-run',
        state: { status: 'idle' },
        turnId: 'turn',
      })
    );
    const abortAttachmentUpload = jest.fn(() => Promise.resolve());
    const storage = {
      getConversationMeta: jest.fn(() => Promise.resolve({ definitionId: 'memeloop:general-assistant' })),
      abortAttachmentUpload,
      beginAttachmentUpload: jest.fn(() =>
        Promise.resolve({
          ok: true,
          conversationId: 'conversation',
          maxChunkBytes: 512 * 1024,
          requestId: 'begin',
          totalBytes: bytes.byteLength,
          uploadId: 'local-upload',
        })
      ),
      commitAttachmentUpload: jest.fn(() =>
        Promise.resolve({
          ok: true,
          attachment: { contentHash, filename: attachment.filename, mimeType: attachment.mimeType, size: bytes.byteLength },
          conversationId: 'conversation',
          requestId: 'commit',
          uploadId: 'local-upload',
        })
      ),
      writeAttachmentUploadChunk,
    } as unknown as MobileAgentStorage;
    const adapter = new MobileRemoteExecutionAdapter({
      createId: durableIds(),
      createRemoteClient: jest.fn(),
      getActiveLocalLoopService: () => undefined,
      getLocalLoopService: () => Promise.resolve({ executePreparedMessage } as unknown as MobileAgentLoopService),
      localPeerId: 'phone-peer',
      storage,
      syncConversation: jest.fn(),
    });
    adapter.switchTarget('conversation', { kind: 'local' });

    await adapter.execute(
      'conversation',
      'inspect',
      attachment,
      [{ tiddlerTitle: 'Design', workspaceName: 'Game' }],
      undefined,
      'compactFirst',
    );

    expect(writeAttachmentUploadChunk).toHaveBeenCalledTimes(2);
    expect(writeAttachmentUploadChunk.mock.calls.map(call => {
      const request = call[0];
      return [request.offset, request.byteLength];
    })).toEqual([
      [0, 512 * 1024],
      [512 * 1024, 188 * 1024],
    ]);
    expect(executePreparedMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        attachment: { contentHash, filename: attachment.filename, mimeType: attachment.mimeType, size: bytes.byteLength },
        conversationId: 'conversation',
        message: 'inspect',
        sendMode: 'compactFirst',
        wikiTiddlers: [{ tiddlerTitle: 'Design', workspaceName: 'Game' }],
      }),
      expect.any(AbortSignal),
      expect.any(Function),
    );
    expect(abortAttachmentUpload).not.toHaveBeenCalled();
    await adapter.dispose();
  });

  it('uses public remote begin/chunk/commit before runTurn and synchronizes only after success', async () => {
    const bytes = Uint8Array.from({ length: 600 * 1024 }, (_, index) => index % 239);
    const attachment = source(bytes);
    const contentHash = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const beginAttachmentUpload = jest.fn(() =>
      Promise.resolve({
        ok: true as const,
        conversationId: 'conversation',
        maxChunkBytes: 512 * 1024,
        requestId: 'begin',
        totalBytes: bytes.byteLength,
        uploadId: 'remote-upload',
      })
    );
    const uploadAttachmentChunk = jest.fn((request: { byteLength: number; conversationId: string; offset: number; requestId: string; uploadId: string }) =>
      Promise.resolve({ ok: true as const, ...request })
    );
    const commitAttachmentUpload = jest.fn((_request: {
      sha256: string;
      size: number;
      uploadId: string;
    }, _options: { signal?: AbortSignal }) =>
      Promise.resolve({
        ok: true as const,
        attachment: { contentHash, filename: attachment.filename, mimeType: attachment.mimeType, size: bytes.byteLength },
        conversationId: 'conversation',
        requestId: 'commit',
        uploadId: 'remote-upload',
      })
    );
    const runTurn = jest.fn((request: {
      conversationId: string;
      requestId: string;
      turnId: string;
      userMessage?: { attachments?: Array<{ contentHash: string }> };
    }) =>
      Promise.resolve({
        ok: true as const,
        conversationId: request.conversationId,
        requestId: request.requestId,
        runId: 'remote-run',
        state: 'accepted' as const,
        turnId: request.turnId,
      })
    );
    const client = {
      beginAttachmentUpload,
      cancel: jest.fn(),
      commitAttachmentUpload,
      deleteTurn: jest.fn(),
      getRunStatus: jest.fn(() =>
        Promise.resolve({
          status: {
            acceptedAt: 1,
            conversationId: 'conversation',
            definitionId: 'memeloop:general-assistant',
            payloadDigest: 'a'.repeat(64),
            requestId: 'request',
            requestPeerId: 'phone-peer',
            runId: 'remote-run',
            state: 'completed' as const,
            turnId: 'turn',
            updatedAt: 2,
          },
        })
      ),
      retryTurn: jest.fn(),
      runTurn,
      uploadAttachmentChunk,
    } as unknown as MobileAgentDeviceRpcClient;
    const syncConversation = jest.fn(() => Promise.resolve());
    const adapter = new MobileRemoteExecutionAdapter({
      createId: durableIds(),
      createRemoteClient: () => client,
      getActiveLocalLoopService: () => undefined,
      getLocalLoopService: jest.fn(),
      localPeerId: 'phone-peer',
      storage: {
        getConversationMeta: jest.fn(() => Promise.resolve({ definitionId: 'memeloop:general-assistant' })),
        getPendingConversationBranchReplacement: jest.fn(() => Promise.resolve(null)),
      } as unknown as MobileAgentStorage,
      syncConversation,
    });
    adapter.switchTarget('conversation', { kind: 'remote', peerId: 'desktop-peer' });

    await adapter.execute('conversation', 'inspect remotely', attachment);

    expect(beginAttachmentUpload).toHaveBeenCalledTimes(1);
    expect(uploadAttachmentChunk.mock.calls.map(call => [call[0].offset, call[0].byteLength])).toEqual([
      [0, 512 * 1024],
      [512 * 1024, 88 * 1024],
    ]);
    const [commitRequest, commitOptions] = commitAttachmentUpload.mock.calls[0];
    expect(commitRequest).toMatchObject({
      sha256: contentHash,
      size: bytes.byteLength,
      uploadId: 'remote-upload',
    });
    expect(commitOptions.signal).toBeInstanceOf(AbortSignal);
    const [runRequest] = runTurn.mock.calls[0];
    expect(runRequest.userMessage?.attachments).toEqual([
      { contentHash, filename: attachment.filename, mimeType: attachment.mimeType, size: bytes.byteLength },
    ]);
    expect(runTurn.mock.calls[0]).toHaveLength(1);
    expect(syncConversation).toHaveBeenCalledWith('desktop-peer', 'conversation', expect.any(AbortSignal));
    await adapter.dispose();
  });

  it('uploads committed local attachments only after ownership and hash verification', async () => {
    const bytes = Uint8Array.from({ length: 8 }, (_, index) => index + 1);
    const reference = {
      contentHash: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
      filename: 'saved.bin',
      mimeType: 'application/octet-stream',
      size: bytes.byteLength,
    };
    const beginAttachmentUpload = jest.fn(() =>
      Promise.resolve({
        ok: true as const,
        conversationId: 'conversation',
        maxChunkBytes: 4,
        requestId: 'begin',
        totalBytes: bytes.byteLength,
        uploadId: 'remote-upload',
      })
    );
    const uploadAttachmentChunk = jest.fn((_request: { byteLength: number; offset: number }) => Promise.resolve({ ok: true as const }));
    const commitAttachmentUpload = jest.fn(() =>
      Promise.resolve({
        ok: true as const,
        attachment: reference,
        conversationId: 'conversation',
        requestId: 'commit',
        uploadId: 'remote-upload',
      })
    );
    const client = {
      beginAttachmentUpload,
      cancel: jest.fn(),
      commitAttachmentUpload,
      deleteTurn: jest.fn(),
      getRunStatus: jest.fn(() => Promise.resolve({ status: { state: 'completed' as const } })),
      retryTurn: jest.fn(),
      runTurn: jest.fn(() => Promise.resolve({ runId: 'remote-run' })),
      uploadAttachmentChunk,
    } as unknown as MobileAgentDeviceRpcClient;
    const conversationReferencesAttachment = jest.fn<
      ReturnType<MobileAgentStorage['conversationReferencesAttachment']>,
      Parameters<MobileAgentStorage['conversationReferencesAttachment']>
    >(() => Promise.resolve(true));
    const verifyAttachment = jest.fn<
      ReturnType<MobileAgentStorage['verifyAttachment']>,
      Parameters<MobileAgentStorage['verifyAttachment']>
    >(() => Promise.resolve(true));
    const storage = {
      getConversationMeta: jest.fn(() => Promise.resolve({ definitionId: 'memeloop:general-assistant' })),
      getPendingConversationBranchReplacement: jest.fn(() => Promise.resolve(null)),
      conversationReferencesAttachment,
      getAttachment: jest.fn(() => Promise.resolve(reference)),
      readAttachmentRange: jest.fn((hash: string, offset: number, maxBytes: number) => {
        expect(hash).toBe(reference.contentHash);
        return Promise.resolve(bytes.slice(offset, offset + maxBytes));
      }),
      verifyAttachment,
    } as unknown as MobileAgentStorage;
    const adapter = new MobileRemoteExecutionAdapter({
      createId: durableIds(),
      createRemoteClient: () => client,
      getActiveLocalLoopService: () => undefined,
      getLocalLoopService: jest.fn(),
      localPeerId: 'phone-peer',
      storage,
      syncConversation: jest.fn(() => Promise.resolve()),
    });
    adapter.switchTarget('conversation', { kind: 'remote', peerId: 'desktop-peer' });

    await adapter.execute('conversation', 'inspect remotely', { kind: 'committed', reference });

    expect(conversationReferencesAttachment).toHaveBeenCalledWith(
      'conversation',
      reference.contentHash,
      expect.anything(),
    );
    expect(verifyAttachment).toHaveBeenCalledWith(reference.contentHash, expect.anything());
    const ownershipOptions = conversationReferencesAttachment.mock.calls[0]?.[2];
    const verificationOptions = verifyAttachment.mock.calls[0]?.[1];
    expect(ownershipOptions?.signal).toBeInstanceOf(AbortSignal);
    expect(verificationOptions?.signal).toBeInstanceOf(AbortSignal);
    expect(uploadAttachmentChunk.mock.calls.map(call => [call[0].offset, call[0].byteLength])).toEqual([
      [0, 4],
      [4, 4],
    ]);
    await adapter.dispose();
  });

  it('rejects a committed attachment that is not referenced by the active conversation', async () => {
    const reference = {
      contentHash: `sha256:${'a'.repeat(64)}`,
      filename: 'private.bin',
      mimeType: 'application/octet-stream',
      size: 1,
    };
    const beginAttachmentUpload = jest.fn();
    const client = {
      beginAttachmentUpload,
      cancel: jest.fn(),
      commitAttachmentUpload: jest.fn(),
      deleteTurn: jest.fn(),
      getRunStatus: jest.fn(),
      retryTurn: jest.fn(),
      runTurn: jest.fn(),
      uploadAttachmentChunk: jest.fn(),
    } as unknown as MobileAgentDeviceRpcClient;
    const adapter = new MobileRemoteExecutionAdapter({
      createId: durableIds(),
      createRemoteClient: () => client,
      getActiveLocalLoopService: () => undefined,
      getLocalLoopService: jest.fn(),
      localPeerId: 'phone-peer',
      storage: {
        getConversationMeta: jest.fn(() => Promise.resolve({ definitionId: 'memeloop:general-assistant' })),
        conversationReferencesAttachment: jest.fn(() => Promise.resolve(false)),
      } as unknown as MobileAgentStorage,
      syncConversation: jest.fn(() => Promise.resolve()),
    });
    adapter.switchTarget('conversation', { kind: 'remote', peerId: 'desktop-peer' });

    await expect(adapter.execute('conversation', 'inspect remotely', { kind: 'committed', reference }))
      .rejects.toThrow('remote_agent_execution_port_failure');
    expect(beginAttachmentUpload).not.toHaveBeenCalled();
    await adapter.dispose();
  });

  it('removes local staging when a source range read fails before execution', async () => {
    const abortAttachmentUpload = jest.fn(() => Promise.resolve());
    const adapter = new MobileRemoteExecutionAdapter({
      createId: durableIds(),
      createRemoteClient: jest.fn(),
      getActiveLocalLoopService: () => undefined,
      getLocalLoopService: jest.fn(),
      localPeerId: 'phone-peer',
      storage: {
        getConversationMeta: jest.fn(() => Promise.resolve({ definitionId: 'memeloop:general-assistant' })),
        abortAttachmentUpload,
        beginAttachmentUpload: jest.fn(() =>
          Promise.resolve({
            ok: true,
            conversationId: 'conversation',
            maxChunkBytes: 512 * 1024,
            requestId: 'begin',
            totalBytes: 4,
            uploadId: 'failed-upload',
          })
        ),
      } as unknown as MobileAgentStorage,
      syncConversation: jest.fn(),
    });
    adapter.switchTarget('conversation', { kind: 'local' });

    await expect(adapter.execute('conversation', 'inspect', {
      filename: 'broken.bin',
      kind: 'source',
      mimeType: 'application/octet-stream',
      readChunk: () => Promise.reject(new Error('source unavailable')),
      totalBytes: 4,
    })).rejects.toBeDefined();

    expect(abortAttachmentUpload).toHaveBeenCalledTimes(1);
    expect(abortAttachmentUpload).toHaveBeenCalledWith('failed-upload', 'conversation', 'phone-peer');
    await adapter.dispose();
  });
});
