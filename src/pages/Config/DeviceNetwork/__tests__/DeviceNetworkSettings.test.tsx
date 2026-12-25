import React from 'react';
import { deviceNetworkService } from '../../../../services/DeviceNetworkService';
import { DeviceNetworkSettings } from '../DeviceNetworkSettings';
jest.mock('../ConversationDefaultSettings', () => ({ ConversationDefaultSettings: () => null }));
jest.mock('../AttachmentCacheSettings', () => ({ AttachmentCacheSettings: () => null }));

const mockRequestInvite = jest.fn(() => Promise.resolve());
const mockRequestLocal = jest.fn(() => Promise.resolve({ status: 'pending' }));
const mockConnectAddress = jest.fn(() => Promise.resolve());
const mockAccept = jest.fn(() => Promise.resolve());
const mockShare = jest.fn((_id: string, _value: boolean) => Promise.resolve());
const mockApplyModel = jest.fn((_provider: string, _model: string, _owner: string, _parameters: unknown) => Promise.resolve());
jest.mock('../../../../services/ExternalAPIService/config', () => ({
  loadAISettings: () => Promise.resolve({ defaultModel: { providerId: 'local', modelId: 'old' } }),
  setDefaultAIModel: (...arguments_: Parameters<typeof mockApplyModel>) => mockApplyModel(...arguments_),
}));
const mockSaveConfig = jest.fn();
jest.mock('../../../../store/config', () => ({ useConfigStore: { getState: () => ({ workflowSettings: {}, sharedModelShortcuts: {}, set: mockSaveConfig }) } }));
const mockRefresh = jest.fn(() => Promise.resolve());
const mockScan = jest.fn();
let mockFocus: { field?: string } = {};
let mockNetwork: Record<string, unknown>;
let mockScanHandler: (data: string) => void;
let mockSyncListener: (result: { peerId: string }) => void;
jest.mock('react-native', () => ({
  Alert: { alert: jest.fn() },
  Linking: { openSettings: jest.fn() },
  StyleSheet: { create: (value: unknown) => value },
  View: 'View',
  KeyboardAvoidingView: 'KeyboardAvoidingView',
  ScrollView: 'ScrollView',
  FlatList: ({ data, renderItem }: { data: Array<{ id: string }>; renderItem: (input: { item: { id: string } }) => React.ReactNode }) => {
    const react = jest.requireActual<typeof import('react')>('react');
    return data.map(item => react.createElement(react.Fragment, { key: item.id }, renderItem({ item })));
  },
}));
jest.mock('react-native-paper', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Button: 'Button',
  IconButton: 'IconButton',
  Searchbar: 'Searchbar',
  Portal: 'Portal',
  Menu: Object.assign(({ visible, anchor, children }: { visible: boolean; anchor: React.ReactNode; children: React.ReactNode }) => visible ? children : anchor, {
    Item: 'MenuItem',
  }),
  Dialog: Object.assign(({ children }: { children: React.ReactNode }) => children, { Title: 'DialogTitle', ScrollArea: 'DialogScroll', Actions: 'DialogActions' }),
  Checkbox: { Item: 'CheckboxItem' },
  Chip: 'Chip',
  Divider: 'Divider',
  SegmentedButtons: 'SegmentedButtons',
  Switch: 'Switch',
  Text: 'Text',
  TextInput: 'TextInput',
  useTheme: () => ({ colors: { error: 'red' } }),
}));
jest.mock('react-native-qrcode-svg', () => 'QRCode');
jest.mock('expo-camera', () => ({ CameraView: 'CameraView' }));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('../../../../hooks/useQRCodeScanner', () => ({
  useQRCodeScanner: ({ onRawScan }: { onRawScan: (data: string) => void }) => {
    mockScanHandler = onRawScan;
    return { qrScannerOpen: false, hasPermission: true, toggleScanner: mockScan, setQrScannerOpen: jest.fn(), handleBarcodeScanned: jest.fn() };
  },
}));
jest.mock('../../../../services/DeviceNetworkService/useDeviceNetwork', () => ({ useDeviceNetwork: () => mockNetwork }));
jest.mock('../../../../services/DeviceNetworkService', () => ({
  deviceNetworkService: {
    observeSync: (listener: typeof mockSyncListener) => {
      mockSyncListener = listener;
      return jest.fn();
    },
    settingsInbox: new (jest.requireActual<typeof import('memeloop/mobile')>('memeloop/mobile').SettingsInbox)(),
    isModelSharingEnabled: () => Promise.resolve(false),
    setModelSharing: (peerId: string, enabled: boolean) => mockShare(peerId, enabled),
  },
}));
jest.mock(
  '../../../../services/DeviceNetworkService/cloudConfig',
  () => ({ loadCloudConfig: () => Promise.resolve(undefined), applyAndSaveCloudConfig: jest.fn(), clearCloudConfig: jest.fn() }),
);
jest.mock('../../focus', () => ({ useConfigFocus: () => mockFocus }));
interface TestNode {
  props: {
    testID?: string;
    children?: React.ReactNode;
    disabled?: boolean;
    value?: boolean;
    onPress(): void;
    onChangeText(value: string): void;
    onValueChange(value: boolean): void;
  };
  findAll(predicate: (node: TestNode) => boolean): TestNode[];
  findByProps(props: Record<string, unknown>): TestNode;
  findAllByProps(props: Record<string, unknown>): TestNode[];
  findByType(type: string): TestNode;
  findAllByType(type: string): TestNode[];
}
interface TestView {
  root: TestNode;
  update(element: React.ReactElement): void;
  unmount(): void;
}
const { create, act } = jest.requireActual<{
  create: (element: React.ReactElement) => TestView;
  act: (work: () => Promise<void>) => Promise<void>;
}>(require.resolve('react-test-renderer', { paths: [require.resolve('jest-expo/package.json')] }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
async function flush(work: () => void | Promise<void>) {
  await act(async () => {
    await work();
  });
}
let view: ReturnType<typeof create>;
const byId = (id: string) => view.root.findByProps({ testID: id });

beforeEach(() => {
  jest.clearAllMocks();
  mockFocus = {};
  mockNetwork = {
    started: true,
    initializing: false,
    pairingInviteAvailable: false,
    localDevice: { displayName: 'Phone', peerId: 'phone' },
    devices: [],
    pairingSessions: [],
    cloudStatus: { status: 'not-configured' },
    refresh: mockRefresh,
    requestPairingInvite: mockRequestInvite,
    requestLocalPairing: mockRequestLocal,
    connectDeviceAddress: mockConnectAddress,
    acceptPairing: mockAccept,
    rejectPairing: jest.fn(),
  };
});
afterEach(async () => {
  await flush(() => {
    view.unmount();
  });
});
async function render() {
  await flush(() => {
    view = create(<DeviceNetworkSettings />);
  });
}

describe('mobile device network settings', () => {
  it('shows the current and offered models and applies the authenticated owner only after confirmation', async () => {
    mockNetwork.devices = [{ peerId: 'sender', displayName: 'Desktop', trusted: true, trustMode: 'local-pairing', reachability: { state: 'online' } }];
    deviceNetworkService.settingsInbox.receive('sender', { kind: 'models', choices: { default: { providerId: 'shared', modelId: 'new' } } });
    await render();
    await flush(() => {
      view.root.findByProps({ accessibilityLabel: 'DeviceNetwork.MoreSync' }).props.onPress();
    });
    await flush(() => {
      view.root.findByProps({ title: 'DeviceNetwork.Review' }).props.onPress();
    });
    expect(view.root.findByProps({ label: 'DeviceNetwork.Fields.default\nold · local → new · shared' })).toBeDefined();
    expect(mockApplyModel).not.toHaveBeenCalled();
    await flush(() => {
      view.root.findByProps({ children: 'DeviceNetwork.ApplySettings' }).props.onPress();
    });
    expect(mockApplyModel).toHaveBeenCalledWith('shared', 'new', 'sender', undefined);
    expect(deviceNetworkService.settingsInbox.snapshot()).toEqual([]);
  });

  it('keeps only filtered shortcuts when the search is cleared and preserves model assignments', async () => {
    mockNetwork.devices = [{ peerId: 'sender', displayName: 'Desktop', trusted: true, trustMode: 'local-pairing', reachability: { state: 'online' } }];
    const models = [{ modelId: 'one', name: 'Chat' }, { modelId: 'two', name: 'Vision' }];
    const catalog = ['east', 'west'].map(providerId => ({ providerId, name: providerId, models }));
    deviceNetworkService.settingsInbox.receive('sender', { kind: 'models', choices: { default: { providerId: 'east', modelId: 'two' } }, catalog });
    await render();
    await flush(() => {
      view.root.findByProps({ accessibilityLabel: 'DeviceNetwork.MoreSync' }).props.onPress();
    });
    await flush(() => {
      view.root.findByProps({ title: 'DeviceNetwork.Review' }).props.onPress();
    });
    await flush(() => {
      view.root.findByProps({ label: 'DeviceNetwork.SelectAll' }).props.onPress();
    });
    await flush(() => {
      view.root.findByType('Searchbar').props.onChangeText('east chat');
    });
    await flush(() => {
      view.root.findByProps({ label: 'DeviceNetwork.SelectMatches' }).props.onPress();
    });
    await flush(() => {
      view.root.findByType('Searchbar').props.onChangeText('');
    });
    expect(view.root.findByProps({ label: 'east (2)', status: 'indeterminate' })).toBeDefined();
    await flush(() => {
      view.root.findByProps({ children: 'DeviceNetwork.ApplySettings' }).props.onPress();
    });
    expect(mockSaveConfig).toHaveBeenCalledWith({ sharedModelShortcuts: { sender: ['["east","one"]'] } });
    expect(mockApplyModel).not.toHaveBeenCalled();
  });

  it('shows the introducer and confirms a relay-only pairing without another approval', async () => {
    const multiaddrs = ['/p2p/desktop/p2p-circuit/p2p/worker'];
    mockNetwork.devices = [{
      peerId: 'worker',
      displayName: 'Worker',
      platform: 'cli',
      trusted: false,
      introducedBy: { peerId: 'desktop', displayName: 'Desktop' },
      trustMode: 'local-pairing',
      reachability: { state: 'nearby', paths: ['relay'] },
      multiaddrs,
    }];
    mockRequestLocal.mockResolvedValueOnce({ status: 'accepted' });
    await render();
    const nearby = byId('device-network-nearby-devices');
    expect(nearby.findAllByProps({ children: 'DeviceNetwork.IntroducedBy' })).not.toHaveLength(0);
    await flush(() => {
      nearby.findByProps({ children: 'DeviceNetwork.Pair' }).props.onPress();
    });
    expect(mockRequestLocal).toHaveBeenCalledWith('worker', { multiaddrs });
    expect(mockAccept).not.toHaveBeenCalled();
    expect(view.root.findAllByProps({ children: 'DeviceNetwork.Paired' })).not.toHaveLength(0);
  });

  it('offers nearby pairing in the main view with the resolved WebSocket address', async () => {
    const multiaddrs = ['/ip4/192.168.1.10/tcp/18181/ws/p2p/desktop'];
    mockNetwork.discoveryStatus = 'scanning';
    mockNetwork.devices = [{
      peerId: 'desktop',
      displayName: 'Nearby Desktop',
      platform: 'desktop',
      trustMode: 'local-pairing',
      trusted: false,
      reachability: { state: 'online', paths: ['lan'] },
      multiaddrs,
    }];
    await render();
    const nearby = byId('device-network-nearby-devices');
    const pair = nearby.findAllByType('Button').find(button => button.props.children === 'DeviceNetwork.Pair');
    expect(pair).toBeDefined();
    expect(view.root.findAllByProps({ testID: 'device-network-advanced' })).toHaveLength(0);
    await flush(() => {
      pair!.props.onPress();
    });
    expect(mockRequestLocal).toHaveBeenCalledWith('desktop', { multiaddrs });
  });

  it('starts with one scan action and a paste option, keeping technical and empty sections out of the main view', async () => {
    await render();
    expect(byId('device-network-scan-invite').props.disabled).toBe(false);
    expect(byId('device-network-paste-invite')).toBeDefined();
    for (
      const hidden of [
        'device-network-invite-unavailable',
        'device-network-local-device',
        'device-network-direct-address',
        'device-network-pairing-requests',
        'device-network-trusted-devices',
      ]
    ) {
      expect(view.root.findAllByProps({ testID: hidden })).toHaveLength(0);
    }
    expect(view.root.findAllByType('Text').filter(text => text.props.children === 'DeviceNetwork.EmptyDevicesHelp')).toHaveLength(1);
    expect(view.root.findAllByProps({ testID: 'device-network-generate-pairing-invite' })).toHaveLength(0);
    expect(view.root.findAllByProps({ testID: 'device-network-advanced' })).toHaveLength(0);
    expect(mockRequestInvite).not.toHaveBeenCalled();
    await flush(() => {
      byId('device-network-advanced-toggle').props.onPress();
    });
    expect(byId('device-network-advanced')).toBeDefined();
    expect(byId('device-network-local-device')).toBeDefined();
    expect(byId('device-network-direct-address')).toBeDefined();
  });

  it('opens advanced settings for a targeted cloud field', async () => {
    mockFocus = { field: 'access-token' };
    await render();
    expect(byId('device-network-advanced')).toBeDefined();
  });

  it('disables pairing during initialization and offers retry after startup failure', async () => {
    mockNetwork.started = false;
    mockNetwork.initializing = true;
    await render();
    expect(byId('device-network-scan-invite').props.disabled).toBe(true);
    mockNetwork.initializing = false;
    mockNetwork.error = new Error('invalid_device_identity');
    mockRefresh.mockRejectedValueOnce(mockNetwork.error);
    await flush(() => {
      view.update(<DeviceNetworkSettings />);
    });
    expect(byId('device-network-refresh').props.children).toBe('DeviceNetwork.RetryStart');
    await flush(() => {
      byId('device-network-refresh').props.onPress();
    });
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    expect(view.root.findAllByProps({ accessibilityRole: 'alert' }).map(text => text.props.children)).toEqual(['DeviceNetwork.ErrorIdentity']);
  });

  it('scans and pastes signed invites without automatically authorizing the peer', async () => {
    await render();
    await flush(() => {
      mockScanHandler('signed-invite');
    });
    expect(mockRequestInvite).toHaveBeenCalledWith('signed-invite');
    await flush(() => {
      byId('device-network-paste-invite').props.onPress();
    });
    await flush(() => {
      byId('device-network-pairing-invite-input').props.onChangeText(' second-invite ');
    });
    await flush(() => {
      byId('device-network-pair-invite').props.onPress();
    });
    expect(mockRequestInvite).toHaveBeenLastCalledWith('second-invite');
    const address = '/ip4/192.168.1.8/tcp/9000/ws/p2p/desktop';
    await flush(() => {
      byId('device-network-paste-invite').props.onPress();
    });
    await flush(() => {
      byId('device-network-pairing-invite-input').props.onChangeText(` ${address} `);
    });
    await flush(() => {
      byId('device-network-pair-invite').props.onPress();
    });
    expect(mockConnectAddress).toHaveBeenCalledWith('desktop', { multiaddrs: [address] });
    expect(mockAccept).not.toHaveBeenCalled();
  });

  it('direct dialing uses the trust-aware connection action and rejects unsupported transport', async () => {
    await render();
    await flush(() => {
      byId('device-network-advanced-toggle').props.onPress();
    });
    await flush(() => {
      byId('device-network-direct-address').props.onChangeText('/ip4/192.168.1.8/tcp/9000/ws/p2p/desktop');
    });
    await flush(() => {
      byId('device-network-direct-connect').props.onPress();
    });
    expect(mockConnectAddress).toHaveBeenCalledWith('desktop', { multiaddrs: ['/ip4/192.168.1.8/tcp/9000/ws/p2p/desktop'] });
    expect(mockAccept).not.toHaveBeenCalled();
    expect(mockRequestLocal).not.toHaveBeenCalled();
    await flush(() => {
      byId('device-network-advanced-toggle').props.onPress();
    });
    await flush(() => {
      byId('device-network-direct-address').props.onChangeText('/ip4/192.168.1.8/tcp/9000/p2p/desktop');
    });
    await flush(() => {
      byId('device-network-direct-connect').props.onPress();
    });
    expect(mockConnectAddress).toHaveBeenCalledTimes(1);
    expect(view.root.findByProps({ accessibilityRole: 'alert' }).props.children).toBe('DeviceNetwork.ErrorTransport');
  });

  it('lets users return from paste without sending or losing their draft', async () => {
    await render();
    await flush(() => {
      byId('device-network-paste-invite').props.onPress();
    });
    expect(view.root.findAllByProps({ testID: 'device-network-scan-invite' })).toHaveLength(0);
    await flush(() => {
      byId('device-network-pairing-invite-input').props.onChangeText('draft');
    });
    await flush(() => {
      byId('device-network-pairing-back').props.onPress();
    });
    expect(byId('device-network-scan-invite')).toBeDefined();
    expect(mockRequestInvite).not.toHaveBeenCalled();
  });

  it('shows trusted devices with sync directly, without technical IDs or empty prompts', async () => {
    mockNetwork.devices = [{ peerId: 'private-peer-id', displayName: 'My Desktop', trusted: true, trustMode: 'local-pairing', reachability: { state: 'online' } }];
    await render();
    expect(byId('device-network-trusted-devices')).toBeDefined();
    expect(view.root.findAllByType('Button').filter(button => button.props.children === 'DeviceNetwork.Sync')).toHaveLength(1);
    expect(view.root.findAllByType('Button').filter(button => button.props.children === 'DeviceNetwork.RemoveTrustedDevice')).toHaveLength(0);
    expect(view.root.findAllByType('Text').some(text => text.props.children === 'private-peer-id' || text.props.children === 'DeviceNetwork.EmptyDevicesHelp')).toBe(false);
    expect(view.root.findAllByProps({ testID: 'device-network-pairing-requests' })).toHaveLength(0);
  });

  it('requires an explicit matching-code confirmation and reminds users to authorize the other side', async () => {
    mockNetwork.pairingSessions = [{ sessionId: 'session', status: 'pending', confirmCode: '123456', remotePeerId: 'desktop', remoteDeviceName: 'Desktop', direction: 'outbound' }];
    await render();
    expect(mockAccept).not.toHaveBeenCalled();
    const ids = view.root.findAll(node => node.props.testID !== undefined).map(node => node.props.testID);
    expect(ids.indexOf('device-network-pairing-requests')).toBeLessThan(ids.indexOf('device-network-scan-invite'));
    const confirm = view.root.findAllByType('Button').find(button => button.props.children === 'DeviceNetwork.ConfirmMatchingCode')!;
    await flush(() => {
      confirm.props.onPress();
    });
    expect(mockAccept).toHaveBeenCalledWith('session');
    expect(mockShare).not.toHaveBeenCalled();
    expect(view.root.findAllByType('Text').some(text => text.props.children === 'DeviceNetwork.AcceptedLocally')).toBe(true);
    mockNetwork.pairingSessions = [];
    mockNetwork.devices = [{ peerId: 'desktop', displayName: 'Desktop', trusted: true, trustMode: 'local-pairing', reachability: { state: 'online' } }];
    await flush(() => {
      view.update(<DeviceNetworkSettings />);
      mockSyncListener({ peerId: 'other' });
    });
    expect(view.root.findAllByProps({ children: 'DeviceNetwork.AcceptedLocally' })).not.toHaveLength(0);
    await flush(() => {
      mockSyncListener({ peerId: 'desktop' });
    });
    expect(view.root.findAllByProps({ children: 'DeviceNetwork.AcceptedLocally' })).toHaveLength(0);
    expect(view.root.findAllByProps({ children: 'DeviceNetwork.Paired' })).not.toHaveLength(0);
  });

  it('grants model access only after explicit consent and successful local confirmation', async () => {
    mockNetwork.pairingSessions = [{ sessionId: 's', status: 'pending', confirmCode: '123456', remotePeerId: 'desktop', remoteDeviceName: 'Desktop', direction: 'inbound' }];
    await render();
    expect(byId('share-models-s').props.value).toBe(false);
    await flush(() => {
      byId('share-models-s').props.onValueChange(true);
    });
    expect(mockShare).not.toHaveBeenCalled();
    await flush(() => {
      view.root.findByProps({ children: 'DeviceNetwork.ConfirmMatchingCode' }).props.onPress();
    });
    expect(mockShare).toHaveBeenCalledWith('desktop', true);
    expect(mockShare.mock.invocationCallOrder[0]).toBeGreaterThan(mockAccept.mock.invocationCallOrder[0]);
  });

  it('offers sharing for local pairings but never for an account-only peer', async () => {
    mockNetwork.devices = ['local-pairing', 'cloud-account'].map(trustMode => ({
      peerId: trustMode,
      displayName: trustMode,
      trustMode,
      trusted: true,
      reachability: { state: 'online' },
    }));
    await render();
    expect(view.root.findAllByType('Switch')).toHaveLength(1);
    await flush(() => {
      byId('share-models-local-pairing').props.onValueChange(true);
    });
    expect(mockShare).toHaveBeenCalledWith('local-pairing', true);
  });
});
