import React from 'react';
import { useDeviceNetwork } from '../useDeviceNetwork';

const mockStart = jest.fn<Promise<void>, []>();
const mockDeviceObserver = jest.fn((..._arguments: unknown[]) => jest.fn());
const mockSessionObserver = jest.fn((..._arguments: unknown[]) => jest.fn());
const mockCloudObserver = jest.fn((..._arguments: unknown[]) => jest.fn());
jest.mock('../index', () => ({
  deviceNetworkService: {
    lanDiscovery: { getStatus: () => 'stopped', observe: () => () => undefined },
    start: () => mockStart(),
    getLocalDevice: () => Promise.resolve({ peerId: 'phone' }),
    listDevices: () => Promise.resolve([]),
    listPairingSessions: () => Promise.resolve([]),
    getCloudStatus: () => ({ status: 'not-configured' }),
    canCreatePairingInvite: () => false,
    observeDevices: (...arguments_: unknown[]) => mockDeviceObserver(...arguments_),
    observePairingSessions: (...arguments_: unknown[]) => mockSessionObserver(...arguments_),
    observeCloudStatus: (...arguments_: unknown[]) => mockCloudObserver(...arguments_),
  },
}));
const { create, act } = jest.requireActual<{
  create: (element: React.ReactElement) => { unmount(): void };
  act: (work: () => Promise<void>) => Promise<void>;
}>(require.resolve('react-test-renderer', { paths: [require.resolve('jest-expo/package.json')] }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let binding: ReturnType<typeof useDeviceNetwork>;
function Harness() {
  binding = useDeviceNetwork();
  return null;
}

it('recovers from startup failure, clears the error, and installs live observers after retry', async () => {
  mockStart.mockRejectedValueOnce(new Error('startup-failed')).mockResolvedValue(undefined);
  let view!: ReturnType<typeof create>;
  await act(async () => {
    view = create(<Harness />);
    await Promise.resolve();
  });
  expect(binding.started).toBe(false);
  expect(binding.initializing).toBe(false);
  expect(binding.error?.message).toBe('startup-failed');
  expect(mockDeviceObserver).not.toHaveBeenCalled();
  await act(async () => {
    await binding.refresh();
  });
  expect(binding.started).toBe(true);
  expect(binding.error).toBeUndefined();
  expect(mockDeviceObserver).toHaveBeenCalledTimes(1);
  expect(mockSessionObserver).toHaveBeenCalledTimes(1);
  const receiveDevices = mockDeviceObserver.mock.calls[0][0] as (devices: { peerId: string }[]) => void;
  await act(async () => {
    receiveDevices([{ peerId: 'new-desktop' }]);
    await Promise.resolve();
  });
  expect(binding.devices).toEqual([{ peerId: 'new-desktop' }]);
  await act(async () => {
    await binding.refresh();
  });
  expect(mockDeviceObserver).toHaveBeenCalledTimes(1);
  await act(async () => {
    view.unmount();
    await Promise.resolve();
  });
  expect(mockDeviceObserver.mock.results[0].value).toHaveBeenCalledTimes(1);
  expect(mockSessionObserver.mock.results[0].value).toHaveBeenCalledTimes(1);
});
