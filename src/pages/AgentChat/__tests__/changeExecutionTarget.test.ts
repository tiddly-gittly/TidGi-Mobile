import { changeMobileExecutionTarget, executionChangeMessageKey } from '../changeExecutionTarget';

function fixture() {
  const events: string[] = [];
  const metadata = { conversationId: 'chat', definitionId: 'assistant', executionPeerId: 'old' };
  const source = {
    getConversationMeta: jest.fn(),
    backgroundTasks: {
      list: jest.fn().mockResolvedValue({ items: [] }),
      move: jest.fn((_input: unknown) => {
        events.push('move');
        return Promise.resolve();
      }),
    },
    scheduledTasks: { list: jest.fn().mockResolvedValue({ items: [], hasMoreAfter: false }) },
  };
  const destination = {
    getConversationMeta: jest.fn(() => {
      events.push('verify');
      return Promise.resolve({ meta: metadata });
    }),
    backgroundTasks: { list: jest.fn(), move: jest.fn() },
    scheduledTasks: { list: jest.fn() },
  };
  const storage = {
    getConversationMeta: jest.fn().mockResolvedValue(metadata),
    appendLocalEvent: jest.fn().mockImplementation(() => {
      events.push('save');
      return Promise.resolve();
    }),
  };
  const options = {
    localPeerId: 'phone',
    conversationId: 'chat',
    current: { kind: 'remote' as const, peerId: 'old' },
    target: { kind: 'remote' as const, peerId: 'new' },
    storage,
    createId: jest.fn((namespace: string) => `${namespace}:one`),
    syncConversation: jest.fn(() => {
      events.push('sync');
      return Promise.resolve();
    }),
    remoteClient: jest.fn().mockImplementation((id: string) => id === 'old' ? source : destination),
  };
  return { events, metadata, storage, source, destination, options };
}

const phone = { kind: 'local' } as const;

describe('explicit mobile execution changes', () => {
  it('recognizes only the two normalized failure codes', () => {
    expect(executionChangeMessageKey(new Error('mobile_execution_change_phone'))).toBe('AgentChat.ForegroundOnly');
    expect(executionChangeMessageKey(new Error('mobile_execution_change_incomplete'))).toBe('AgentChat.ExecutionChangeIncomplete');
    expect(executionChangeMessageKey(new Error('unexpected raw detail'))).toBeUndefined();
    expect(executionChangeMessageKey({ message: 'mobile_execution_change_phone' })).toBeUndefined();
  });

  it('does not overwrite a concurrent ownership update or duplicate a successful projected event', async () => {
    const { metadata, options, storage } = fixture();
    storage.getConversationMeta.mockResolvedValueOnce(metadata).mockResolvedValueOnce({ ...metadata, executionPeerId: 'third' });
    await expect(changeMobileExecutionTarget(options)).rejects.toMatchObject({ reason: 'incomplete' });
    storage.getConversationMeta.mockResolvedValueOnce(metadata).mockResolvedValueOnce({ ...metadata, executionPeerId: 'new' });
    expect(await changeMobileExecutionTarget(options)).toBe(true);
    expect(storage.appendLocalEvent).not.toHaveBeenCalled();
  });

  it('syncs and verifies the destination, asks the source to move the whole conversation, then writes the owner', async () => {
    const { events, source, destination, options, storage } = fixture();
    expect(await changeMobileExecutionTarget(options)).toBe(true);
    expect(events).toEqual(['sync', 'verify', 'move', 'save']);
    expect(options.syncConversation).toHaveBeenCalledWith('new', 'chat');
    expect(destination.getConversationMeta).toHaveBeenCalledWith({ conversationId: 'chat' });
    expect(destination.backgroundTasks.move).not.toHaveBeenCalled();
    expect(source.backgroundTasks.list).not.toHaveBeenCalled();
    expect(source.backgroundTasks.move).toHaveBeenCalledWith({
      conversationId: 'chat',
      fromNodeId: 'old',
      toNodeId: 'new',
      transferId: 'mobile-execution-transfer:one',
    });
    expect(storage.appendLocalEvent).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: 'chat',
      originNodeId: 'phone',
      patch: { executionPeerId: 'new' },
      eventId: 'mobile-execution-host:one',
    }));
  });

  it('does nothing on reselect and does not synthesize a transfer from this phone', async () => {
    const { events, source, options, metadata } = fixture();
    expect(await changeMobileExecutionTarget({ ...options, target: options.current })).toBe(false);
    expect(events).toEqual([]);
    metadata.executionPeerId = 'phone';
    expect(await changeMobileExecutionTarget({ ...options, current: phone })).toBe(true);
    expect(events).toEqual(['sync', 'verify', 'save']);
    expect(source.backgroundTasks.move).not.toHaveBeenCalled();
  });

  it.each(['sync', 'verification', 'move', 'stale source'])('does not publish a new device on %s failure', async failure => {
    const { source, options, destination, storage, metadata } = fixture();
    if (failure === 'sync') options.syncConversation.mockRejectedValueOnce(new Error('partial'));
    if (failure === 'verification') destination.getConversationMeta.mockResolvedValueOnce({ meta: { ...metadata, executionPeerId: 'foreign' } });
    if (failure === 'move') source.backgroundTasks.move.mockRejectedValueOnce(new Error('source unreachable'));
    if (failure === 'stale source') storage.getConversationMeta.mockResolvedValueOnce({ ...metadata, executionPeerId: 'other' });
    await expect(changeMobileExecutionTarget(options)).rejects.toMatchObject({ reason: 'incomplete' });
    if (failure !== 'move') expect(source.backgroundTasks.move).not.toHaveBeenCalled();
    expect(storage.appendLocalEvent).not.toHaveBeenCalled();
  });

  it('fences overlapping selections for the same conversation', async () => {
    const { options, source } = fixture();
    const first = changeMobileExecutionTarget(options);
    await expect(changeMobileExecutionTarget({ ...options, target: phone })).rejects.toMatchObject({ reason: 'incomplete' });
    await first;
    expect(source.backgroundTasks.move).toHaveBeenCalledTimes(1);
  });

  it.each([{ state: 'active' }, { state: 'stopping' }, { state: 'finished', delivery: 'pending' }, { state: 'needsRepair' }])(
    'checks later pages before returning to the phone: %o',
    async task => {
      const { options, source, storage } = fixture();
      source.backgroundTasks.list.mockResolvedValueOnce({ items: [{ state: 'finished' }], nextCursor: 'older' }).mockResolvedValueOnce({ items: [task] });
      await expect(changeMobileExecutionTarget({ ...options, target: phone })).rejects.toMatchObject({ reason: 'phone' });
      expect(source.backgroundTasks.list).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'older', ownerNodeId: 'old' }));
      expect(source.backgroundTasks.move).not.toHaveBeenCalled();
      expect(storage.appendLocalEvent).not.toHaveBeenCalled();
    },
  );

  it('checks descendants of finished delegations without blocking idle child history', async () => {
    const { source, options, storage } = fixture();
    const history = { items: [{ kind: 'agent', state: 'finished', childConversationId: 'child' }] };
    source.backgroundTasks.list.mockResolvedValueOnce(history).mockResolvedValueOnce({ items: [{ state: 'registered' }] });
    await expect(changeMobileExecutionTarget({ ...options, target: phone })).rejects.toMatchObject({ reason: 'phone' });
    expect(source.backgroundTasks.list).toHaveBeenLastCalledWith(expect.objectContaining({ conversationId: 'child' }));
    expect(storage.appendLocalEvent).not.toHaveBeenCalled();
    source.backgroundTasks.list.mockResolvedValueOnce(history);
    expect(await changeMobileExecutionTarget({ ...options, target: phone })).toBe(true);
    expect(source.scheduledTasks.list).toHaveBeenLastCalledWith(expect.objectContaining({ agentInstanceId: 'child' }));
  });

  it('blocks active or paused schedules but keeps foreground-only selection for an idle conversation', async () => {
    const { options, source, storage } = fixture();
    source.scheduledTasks.list.mockResolvedValueOnce({ items: [{ state: 'paused' }] });
    await expect(changeMobileExecutionTarget({ ...options, target: phone })).rejects.toMatchObject({ reason: 'phone' });
    expect(source.scheduledTasks.list).toHaveBeenCalledWith(expect.objectContaining({ agentInstanceId: 'chat', states: ['active', 'paused'] }));
    expect(storage.appendLocalEvent).not.toHaveBeenCalled();
    expect(await changeMobileExecutionTarget({ ...options, target: phone })).toBe(true);
    expect(storage.appendLocalEvent).toHaveBeenCalledWith(expect.objectContaining({ patch: { executionPeerId: 'phone' } }));
  });
});
