import type { Device, RemoteAgentExecutionTarget } from 'memeloop/mobile';
import React, { StrictMode, useState } from 'react';
import type { MobileAgentStorage } from '../../../services/AgentStorageService';
import { getMobileExecutionRuntime } from '../executionRuntime';
import { executionHosts, persistMobileExecutionTarget, restoredExecutionTargetId, selectMobileExecutionTarget, useExecutionTargetSelection } from '../useExecutionTargetSelection';

it('shows the saved host once and keeps a discovered phone separate from paired executors', () => {
  const phone: Device = {
    peerId: 'phone',
    displayName: 'Test phone',
    platform: 'mobile',
    trustMode: 'local-pairing',
    reachability: { state: 'nearby', paths: ['lan'] },
    capabilities: { agentLoop: true, hasWiki: false, imChannels: [], mcpServers: [], tools: [], wikis: [] },
  };
  const desktop: Device = { ...phone, peerId: 'desktop', platform: 'desktop', trusted: true };
  expect(executionHosts([desktop, phone], 'local', 'peer:phone')).toEqual({ selected: phone, available: [desktop], showSavedHost: true });
  expect(executionHosts([desktop], 'local', 'peer:phone')).toMatchObject({ available: [desktop], showSavedHost: true });
  expect(executionHosts([desktop, { ...phone, trusted: true }], 'local', 'peer:phone').showSavedHost).toBe(false);
});

it('stores the host identity, not the author or relay, and maps only the matching device to local', async () => {
  const appendLocalEvent = jest.fn();
  await persistMobileExecutionTarget({ appendLocalEvent }, 'conversation', 'phone', { kind: 'remote', peerId: 'mac' }, 'choose');
  expect(appendLocalEvent).toHaveBeenCalledWith(expect.objectContaining({ originNodeId: 'phone', patch: { executionPeerId: 'mac' } }));
  expect(restoredExecutionTargetId('relay', 'mac')).toBe('peer:mac');
  expect(restoredExecutionTargetId('mac', 'mac')).toBe('local');
  expect(restoredExecutionTargetId('phone')).toBe('local');
  await persistMobileExecutionTarget({ appendLocalEvent }, 'conversation', 'phone', { kind: 'local' }, 'return');
  expect(appendLocalEvent).toHaveBeenLastCalledWith(expect.objectContaining({ patch: { executionPeerId: 'phone' } }));
});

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
  function Screen({ conversationId, persistedId }: { conversationId: string; persistedId?: string }) {
    const [targetId, setTargetId] = useState('local');
    useExecutionTargetSelection(runtime, conversationId, targetId, setTargetId, persistedId);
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
    await flush(() => {
      view.update(<Screen conversationId='first' persistedId='peer:offline-host' />);
    });
    expect(selected).toBe('peer:offline-host');
    expect(runtime.getSnapshot('first').target).toEqual({ kind: 'remote', peerId: 'offline-host' });
  } finally {
    await flush(() => {
      view.unmount();
    });
    await runtime.dispose();
  }
});
