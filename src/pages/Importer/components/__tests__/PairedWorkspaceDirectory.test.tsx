import React from 'react';
import { PairedWorkspaceDirectory } from '../PairedWorkspaceDirectory';
const mockDirectory = jest.fn<Promise<unknown>, unknown[]>();
const mockImportData = jest.fn<Promise<unknown>, unknown[]>();
const mockNetwork = {
  devices: [{ peerId: 'desktop', displayName: 'My desktop', trusted: true, platform: 'desktop', reachability: { state: 'online' } }],
  error: undefined,
  refresh: () => Promise.resolve(),
};
jest.mock('../../../../services/DeviceNetworkService/useDeviceNetwork', () => ({ useDeviceNetwork: () => mockNetwork }));
jest.mock('../../../../services/WorkspaceDirectoryService', () => ({
  isPairedDesktop: (device: { trusted: boolean }) => device.trusted,
  loadRemoteWorkspaceDirectory: (...arguments_: unknown[]) => mockDirectory(...arguments_),
  loadRemoteWorkspaceImportData: (...arguments_: unknown[]) => mockImportData(...arguments_),
}));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('@react-navigation/native', () => ({ useIsFocused: () => true }));
jest.mock('../../../../store/workspace', () => ({ useWorkspaceStore: (select: (value: { workspaces: never[] }) => unknown) => select({ workspaces: [] }) }));
jest.mock(
  'react-native',
  () => ({ AppState: { currentState: 'active', addEventListener: () => ({ remove: () => undefined }) }, View: 'View', StyleSheet: { create: (value: unknown) => value } }),
);
jest.mock('react-native-paper', () => {
  const React = jest.requireActual<typeof import('react')>('react');
  const component = (name: string) => (props: object) => React.createElement(name, props);
  return {
    Button: component('Button'),
    Text: component('Text'),
    Searchbar: component('Searchbar'),
    List: { Item: (props: { right: () => React.ReactNode }) => React.createElement('Item', props, props.right()) },
  };
});
interface Node {
  props: { children: string; title: string; disabled?: boolean; onPress: () => void };
  findAllByType: (type: string) => Node[];
}
interface View {
  root: Node;
  unmount: () => void;
  update: (element: React.ReactElement) => void;
}
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { create, act } = jest.requireActual<{ create: (element: React.ReactElement) => View; act: (work: () => Promise<void>) => Promise<void> }>(
  require.resolve('react-test-renderer', { paths: [require.resolve('jest-expo/package.json')] }),
);
it('refreshes directory entries and passes selected credentials to the existing import callback', async () => {
  const entry = { workspaceId: 'wiki', workspaceName: 'My notes', syncType: 'git', available: true };
  mockDirectory.mockResolvedValue([entry]);
  const payload = { workspaceId: 'wiki', workspaceName: 'My notes', baseUrl: 'https://example.test', token: 'secret' };
  mockImportData.mockResolvedValue(payload);
  const select = jest.fn();
  let view: View;
  await act(async () => {
    await Promise.resolve();
    view = create(<PairedWorkspaceDirectory onSelect={select} onOpenPairing={jest.fn()} />);
  });
  const press = async (label: string) => {
    await act(async () => {
      await Promise.resolve();
      view.root.findAllByType('Button').find(node => node.props.children === label)!.props.onPress();
    });
  };
  expect(mockDirectory).toHaveBeenCalledWith('desktop', expect.any(AbortSignal));
  expect(view!.root.findAllByType('Item')[0].props.title).toBe('My notes');
  expect(mockImportData).not.toHaveBeenCalled();
  await press('WorkspaceDirectory.Select');
  expect(select).toHaveBeenCalledWith(payload, { peerId: 'desktop', workspaceId: 'wiki' });
  mockDirectory.mockResolvedValue([]);
  await press('WorkspaceDirectory.Refresh');
  expect(view!.root.findAllByType('Item')).toHaveLength(0);
  await act(async () => {
    await Promise.resolve();
    view.unmount();
  });
});
