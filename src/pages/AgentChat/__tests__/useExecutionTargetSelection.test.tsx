import type { RemoteAgentExecutionTarget } from 'memeloop/mobile';
import React, { StrictMode, useState } from 'react';
import type { MobileAgentStorage } from '../../../services/AgentStorageService';
import { getMobileExecutionRuntime } from '../executionRuntime';
import { selectMobileExecutionTarget, useExecutionTargetSelection } from '../useExecutionTargetSelection';

const { create, act } = jest.requireActual<{
  create: (element: React.ReactElement) => { update(element: React.ReactElement): void; unmount(): void };
  act: (action: () => Promise<void>) => Promise<void>;
}>(require.resolve('react-test-renderer', { paths: [require.resolve('jest-expo/package.json')] }));

it('retains picker choices through effects, conversation changes and remount', async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const runtime = getMobileExecutionRuntime({
    localPeerId: 'picker-test',
    createId: () => 'id',
    createRemoteClient: jest.fn(),
    getActiveLocalLoopService: () => undefined,
    getLocalLoopService: jest.fn(),
    storage: {} as MobileAgentStorage,
    syncConversation: () => Promise.resolve(),
  });
  let selected = '';
  let pick!: (target: RemoteAgentExecutionTarget) => void;
  function Screen({ conversationId }: { conversationId: string }) {
    const [targetId, setTargetId] = useState('local');
    useExecutionTargetSelection(runtime, conversationId, targetId, setTargetId);
    selected = targetId;
    pick = target => {
      selectMobileExecutionTarget(runtime, conversationId, target, setTargetId);
    };
    return null;
  }
  const screen = (id: string) => (
    <StrictMode>
      <Screen conversationId={id} />
    </StrictMode>
  );
  let view!: ReturnType<typeof create>;
  const flush = async (action: () => void) =>
    act(async () => {
      action();
      for (let index = 0; index < 20; index++) await Promise.resolve();
    });
  try {
    await flush(() => {
      view = create(screen('first'));
    });
    expect(selected).toBe('local');
    await flush(() => {
      pick({ kind: 'remote', peerId: 'desktop' });
    });
    expect(selected).toBe('peer:desktop');
    expect(runtime.getSnapshot('first').target).toEqual({ kind: 'remote', peerId: 'desktop' });
    await flush(() => {
      view.update(screen('second'));
    });
    await flush(() => {
      pick({ kind: 'local' });
    });
    expect(selected).toBe('local');
    await flush(() => {
      view.update(screen('first'));
    });
    expect(selected).toBe('peer:desktop');
    await flush(() => {
      view.unmount();
    });
    await flush(() => {
      view = create(screen('first'));
    });
    expect(selected).toBe('peer:desktop');
    await flush(() => {
      pick({ kind: 'local' });
    });
    expect(selected).toBe('local');
    expect(runtime.getSnapshot('first').target).toEqual({ kind: 'local' });
  } finally {
    await flush(() => {
      view.unmount();
    });
    await runtime.dispose();
  }
});
