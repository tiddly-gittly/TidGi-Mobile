import type { Device } from 'memeloop/device-network';
import React from 'react';
import { usePairedWorkspaceDirectory } from '../usePairedWorkspaceDirectory';
let mockFocused = true;
let mockAppStateListener: (state: string) => void = () => undefined;
const mockDirectory = jest.fn<Promise<unknown>, unknown[]>();
jest.mock('@react-navigation/native', () => ({ useIsFocused: () => mockFocused }));
jest.mock('react-native', () => ({
  AppState: {
    currentState: 'active',
    addEventListener: (_event: string, callback: (state: string) => void) => {
      mockAppStateListener = callback;
      return { remove: () => undefined };
    },
  },
}));
jest.mock('../../../../services/WorkspaceDirectoryService', () => ({ loadRemoteWorkspaceDirectory: (...arguments_: unknown[]) => mockDirectory(...arguments_) }));
interface View {
  update: (element: React.ReactElement) => void;
  unmount: () => void;
}
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { create, act } = jest.requireActual<{ create: (element: React.ReactElement) => View; act: (work: () => Promise<void>) => Promise<void> }>(
  require.resolve('react-test-renderer', { paths: [require.resolve('jest-expo/package.json')] }),
);
const desktops = [{ peerId: 'desktop', reachability: { state: 'online' } }] as Device[];
let state: ReturnType<typeof usePairedWorkspaceDirectory>;
function Harness() {
  state = usePairedWorkspaceDirectory(desktops, false);
  return null;
}
it('automatically reflects create/rename/delete, pauses in background and refreshes on focus', async () => {
  jest.useFakeTimers();
  mockDirectory.mockResolvedValue([{ workspaceId: 'one', workspaceName: 'Original' }]);
  let view: View;
  await act(async () => {
    await Promise.resolve();
    view = create(<Harness />);
  });
  expect(mockDirectory).toHaveBeenCalledTimes(1);
  expect(state.entries[0].workspaceName).toBe('Original');
  mockDirectory.mockResolvedValue([{ workspaceId: 'one', workspaceName: 'Renamed' }, { workspaceId: 'two', workspaceName: 'New' }]);
  await act(async () => {
    jest.advanceTimersByTime(15_000);
    await Promise.resolve();
  });
  expect(state.entries.map(entry => entry.workspaceName)).toEqual(['Renamed', 'New']);
  await act(async () => {
    mockAppStateListener('background');
    await Promise.resolve();
  });
  const calls = mockDirectory.mock.calls.length;
  await act(async () => {
    jest.advanceTimersByTime(60_000);
    await Promise.resolve();
  });
  expect(mockDirectory).toHaveBeenCalledTimes(calls);
  mockDirectory.mockResolvedValue([{ workspaceId: 'two', workspaceName: 'New' }]);
  await act(async () => {
    mockAppStateListener('active');
    await Promise.resolve();
  });
  expect(state.entries.map(entry => entry.workspaceId)).toEqual(['two']);
  mockFocused = false;
  await act(async () => {
    await Promise.resolve();
    view.update(<Harness />);
  });
  const blurredCalls = mockDirectory.mock.calls.length;
  await act(async () => {
    jest.advanceTimersByTime(60_000);
    await Promise.resolve();
  });
  expect(mockDirectory).toHaveBeenCalledTimes(blurredCalls);
  mockFocused = true;
  await act(async () => {
    await Promise.resolve();
    view.update(<Harness />);
  });
  expect(mockDirectory.mock.calls.length).toBe(blurredCalls + 1);
  await act(async () => {
    await Promise.resolve();
    view.unmount();
  });
  jest.useRealTimers();
});

it('prefers an online desktop and backs off failed polls while retaining the last directory', async () => {
  jest.useFakeTimers();
  mockDirectory.mockReset();
  mockFocused = true;
  desktops[0].reachability.state = 'offline';
  desktops.push({ peerId: 'other', reachability: { state: 'online' } } as Device);
  mockDirectory.mockResolvedValue([{ workspaceId: 'one', workspaceName: 'Keep this entry' }]);
  let view: View;
  await act(async () => {
    await Promise.resolve();
    view = create(<Harness />);
  });
  expect(state.peerId).toBe('other');
  mockDirectory.mockRejectedValue(new Error('offline'));
  await act(async () => {
    jest.advanceTimersByTime(15_000);
    await Promise.resolve();
  });
  expect(state.error).toBe(true);
  expect(state.entries[0].workspaceName).toBe('Keep this entry');
  const calls = mockDirectory.mock.calls.length;
  await act(async () => {
    jest.advanceTimersByTime(20_000);
    await Promise.resolve();
  });
  expect(mockDirectory).toHaveBeenCalledTimes(calls);
  await act(async () => {
    jest.advanceTimersByTime(10_000);
    await Promise.resolve();
  });
  expect(mockDirectory).toHaveBeenCalledTimes(calls + 1);
  await act(async () => {
    await Promise.resolve();
    view.unmount();
  });
  desktops.pop();
  desktops[0].reachability.state = 'online';
  jest.useRealTimers();
});
