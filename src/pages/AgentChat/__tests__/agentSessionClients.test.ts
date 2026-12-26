import { AgentSessionController } from 'memeloop/mobile';
import type { MobileAgentStorage } from '../../../services/AgentStorageService';
import { createMobileAgentSessionClients, startMobileAgentSession } from '../agentSessionClients';

function createExecutor() {
  return {
    cancel: jest.fn(() => Promise.resolve()),
    delete: jest.fn(),
    retry: jest.fn(),
    send: jest.fn(() => Promise.resolve()),
    subscribeToTransientMessages: () => () => {},
  };
}

function expectCanonicalAbsentCursors(value: unknown): void {
  expect(Reflect.ownKeys(value as object)).not.toContain('previousCursor');
  expect(Reflect.ownKeys(value as object)).not.toContain('nextCursor');
  expect(JSON.parse(JSON.stringify(value))).toStrictEqual(value);
}

describe('mobile shared session boundary', () => {
  it('publishes a committed workflow change to the same session without creating an agent', async () => {
    const switchConversationWorkflow = jest.fn().mockResolvedValue(undefined);
    const clients = createMobileAgentSessionClients({
      switchConversationWorkflow,
      getConversationMeta: () => Promise.resolve({ definitionId: 'two', lastMessageTimestamp: 1 }),
      getAgentDefinition: () => Promise.resolve({ id: 'two', name: 'Next', description: '' }),
    } as unknown as MobileAgentStorage, createExecutor());
    const changed = jest.fn();
    const unsubscribe = clients.instanceClient.subscribeToUpdates('conversation', changed);
    await clients.switchWorkflow('conversation', 'phone', 'one', 'two');
    expect(switchConversationWorkflow).toHaveBeenCalledWith('conversation', 'phone', 'one', 'two');
    expect(changed).toHaveBeenCalledWith({ agentDefId: 'two', name: 'Next' });
    unsubscribe();
  });

  it('rejects workflow changes on a remote target before writing local metadata', async () => {
    const switchConversationWorkflow = jest.fn();
    const clients = createMobileAgentSessionClients({ switchConversationWorkflow } as unknown as MobileAgentStorage, {
      ...createExecutor(),
      isRemote: () => true,
    });
    await expect(clients.switchWorkflow('conversation', 'phone', 'one', 'two')).rejects.toThrow('mobile_remote_workflow_switch_unavailable');
    expect(switchConversationWorkflow).not.toHaveBeenCalled();
  });

  it('opens synced remote-only history offline and sends on the same session after reconnecting', async () => {
    const executor = createExecutor();
    const target = { agentId: 'synced-main', conversationId: 'synced-main' };
    const metadata = { ...target, executionPeerId: 'mwc', title: 'Planning', definitionId: 'personal-mjs', lastMessageTimestamp: 1 };
    let online = false;
    executor.send.mockImplementation(() => online ? Promise.resolve() : Promise.reject(new Error('offline')));
    const clients = createMobileAgentSessionClients({
      getConversationMeta: () => Promise.resolve(metadata),
      observeConversation: () => () => {},
      getMessagePage: () =>
        Promise.resolve({
          reset: false,
          conversationId: target.conversationId,
          revision: 'revision-1',
          items: [{
            messageId: 'turn',
            turnId: 'turn',
            conversationId: target.conversationId,
            originNodeId: 'mwc',
            originSequence: 1,
            lamportClock: 1,
            role: 'user',
            content: 'saved offline',
            timestamp: 1,
          }],
          hasMoreBefore: false,
          hasMoreAfter: false,
        }),
    } as unknown as MobileAgentStorage, { ...executor, isRemote: () => true });
    const controller = new AgentSessionController({
      agentInstanceClient: clients.instanceClient,
      conversationClient: clients.conversationClient,
      maxResidentMessages: 50,
      maxResidentBytes: 256 * 1024,
    });
    await controller.start(target);
    expect(controller.getSnapshot().error).toBeNull();
    expect(controller.getSnapshot()).toMatchObject({
      agent: { id: 'synced-main', agentDefId: metadata.definitionId, name: metadata.title },
      messages: [expect.objectContaining({ content: 'saved offline' })],
    });
    online = true;
    await controller.sendMessage('resume');
    expect(executor.send).toHaveBeenCalledWith(target.conversationId, 'resume', undefined, undefined, expect.anything(), undefined);
    controller.stop();
    const abort = new AbortController();
    abort.abort(new Error('target changed'));
    await expect(clients.instanceClient.fetchAgent('synced-main', { signal: abort.signal })).rejects.toThrow('target changed');
  });

  it('contains an unexpected controller start rejection instead of creating an unhandled promise', async () => {
    const failure = new Error('invalid session target');
    const onUnexpectedError = jest.fn();
    const controller = { start: jest.fn().mockRejectedValue(failure) };

    expect(() => {
      startMobileAgentSession(
        controller,
        { agentId: 'agent', conversationId: 'conversation' },
        onUnexpectedError,
      );
    }).not.toThrow();
    await Promise.resolve();

    expect(controller.start).toHaveBeenCalledWith({ agentId: 'agent', conversationId: 'conversation' });
    expect(onUnexpectedError).toHaveBeenCalledWith(failure);
  });

  it('passes portable attachment sources and wiki descriptors to the coordinator executor unchanged', async () => {
    const send = jest.fn(() => Promise.resolve());
    const source = {
      kind: 'source' as const,
      filename: 'design.md',
      mimeType: 'text/markdown',
      totalBytes: 7,
      readChunk: jest.fn(() => Promise.resolve(new Uint8Array([1]))),
    };
    const wikiTiddlers = [{ tiddlerTitle: 'Game Design', workspaceName: 'Project' }];
    const clients = createMobileAgentSessionClients({} as MobileAgentStorage, {
      cancel: jest.fn(() => Promise.resolve()),
      delete: jest.fn(),
      retry: jest.fn(),
      send,
      subscribeToTransientMessages: () => () => {},
    });
    const signal = new AbortController().signal;

    await clients.conversationClient.sendMessage(
      'conversation',
      'review attachment',
      source,
      wikiTiddlers,
      { signal, sendMode: 'custom' },
    );

    expect(send).toHaveBeenCalledWith('conversation', 'review attachment', source, wikiTiddlers, signal, 'custom');
  });

  it('omits absent cursors from terminal message-page, window and turn-detail results', async () => {
    const storage = {
      getMessagePage: jest.fn().mockResolvedValue({
        reset: false as const,
        conversationId: 'conversation',
        revision: 'revision-1',
        items: [],
        hasMoreBefore: false,
        hasMoreAfter: false,
      }),
      getMessageWindowAround: jest.fn().mockResolvedValue({
        reset: false as const,
        conversationId: 'conversation',
        revision: 'revision-1',
        focus: { kind: 'message' as const, messageId: 'message-1', turnId: 'turn-1', cursor: 'turn-cursor' },
        items: [],
        hasMoreBefore: false,
        hasMoreAfter: false,
      }),
      getTurnDetail: jest.fn().mockResolvedValue({
        turnId: 'turn-1',
        items: [],
        hasMoreBefore: false,
        hasMoreAfter: false,
      }),
    } as unknown as MobileAgentStorage;
    const clients = createMobileAgentSessionClients(storage, createExecutor());

    const page = await clients.conversationClient.getMessagePage('conversation', {
      direction: 'backward',
      limit: 50,
      maxBytes: 256 * 1024,
    });
    const window = await clients.conversationClient.getMessageWindowAround({
      conversationId: 'conversation',
      expectedRevision: 'revision-1',
      focus: { kind: 'message', messageId: 'message-1', turnId: 'turn-1', cursor: 'turn-cursor' },
      maxMessages: 50,
      maxBytes: 256 * 1024,
    });
    const detail = await clients.conversationClient.getTurnDetail({
      conversationId: 'conversation',
      turnId: 'turn-1',
      limit: 50,
      maxBytes: 256 * 1024,
    });

    expectCanonicalAbsentCursors(page);
    expectCanonicalAbsentCursors(window);
    expectCanonicalAbsentCursors(detail);
  });

  it('rejects turn-detail budgets instead of silently clamping caller input', async () => {
    const getTurnDetail = jest.fn();
    const clients = createMobileAgentSessionClients({ getTurnDetail } as unknown as MobileAgentStorage, createExecutor());

    await expect(clients.conversationClient.getTurnDetail({
      conversationId: 'conversation',
      turnId: 'turn-1',
      limit: 51,
      maxBytes: 256 * 1024,
    })).rejects.toThrow('mobile_agent_message_page_limit_exceeded');
    await expect(clients.conversationClient.getTurnDetail({
      conversationId: 'conversation',
      turnId: 'turn-1',
      limit: 50,
      maxBytes: 256 * 1024 + 1,
    })).rejects.toThrow('mobile_agent_message_page_byte_budget_exceeded');
    expect(getTurnDetail).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'message page',
      storage: {
        getMessagePage: jest.fn().mockResolvedValue({
          reset: false as const,
          conversationId: 'conversation',
          revision: 'revision-1',
          items: [],
          hasMoreBefore: true,
          hasMoreAfter: false,
        }),
      },
      invoke: (clients: ReturnType<typeof createMobileAgentSessionClients>) =>
        clients.conversationClient.getMessagePage('conversation', {
          direction: 'backward',
          limit: 50,
          maxBytes: 256 * 1024,
        }),
    },
    {
      name: 'message window',
      storage: {
        getMessageWindowAround: jest.fn().mockResolvedValue({
          reset: false as const,
          conversationId: 'conversation',
          revision: 'revision-1',
          focus: { kind: 'message' as const, messageId: 'message-1', turnId: 'turn-1', cursor: 'turn-cursor' },
          items: [],
          hasMoreBefore: false,
          hasMoreAfter: true,
        }),
      },
      invoke: (clients: ReturnType<typeof createMobileAgentSessionClients>) =>
        clients.conversationClient.getMessageWindowAround({
          conversationId: 'conversation',
          expectedRevision: 'revision-1',
          focus: { kind: 'message', messageId: 'message-1', turnId: 'turn-1', cursor: 'turn-cursor' },
          maxMessages: 50,
          maxBytes: 256 * 1024,
        }),
    },
  ])('fails closed when the $name host result omits a required boundary cursor', async ({ storage, invoke }) => {
    const clients = createMobileAgentSessionClients(storage as unknown as MobileAgentStorage, createExecutor());

    await expect(invoke(clients)).rejects.toThrow('conversation_page_boundary_cursor_missing');
  });
});
