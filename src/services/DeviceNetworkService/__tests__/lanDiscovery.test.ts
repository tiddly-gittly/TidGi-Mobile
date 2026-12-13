const mockAppStateListeners: Array<(state: string) => void> = [];
const mockEvents = new Map<string, (...arguments_: unknown[]) => void>();
const mockScan = jest.fn();
const mockStop = jest.fn();
const mockRemove = jest.fn();
const mockPermission = jest.fn().mockResolvedValue('granted');
const mockNativeModules: Record<string, unknown> = { RNZeroconf: {} };

jest.mock('react-native', () => ({
  get NativeModules() {
    return mockNativeModules;
  },
  AppState: {
    currentState: 'active',
    addEventListener: (_event: string, listener: (state: string) => void) => {
      mockAppStateListeners.push(listener);
      return { remove: jest.fn() };
    },
  },
}));
jest.mock('react-native-zeroconf', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    checkLocalNetworkAccess: mockPermission,
    scan: mockScan,
    stop: mockStop,
    on: (event: string, listener: (...arguments_: unknown[]) => void) => {
      mockEvents.set(event, listener);
    },
    removeDeviceListeners: mockRemove,
    removeAllListeners: jest.fn(),
  })),
}));

import { MobileLanDiscovery, parseLanService } from '../lanDiscovery';

const service = { name: 'desktop', port: 18181, addresses: ['192.168.1.10'], txt: { v: '1', transport: 'ws', peer: '12D3KooW' + 'a'.repeat(44) } };
const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

describe('native LAN discovery', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    mockEvents.clear();
    mockAppStateListeners.length = 0;
    mockPermission.mockResolvedValue('granted');
    mockNativeModules.RNZeroconf = {};
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('builds addresses from resolved LAN hosts and port, ignoring TXT URLs', () => {
    expect(parseLanService({ ...service, txt: { ...service.txt, address: 'ws://evil.example' } })?.multiaddrs).toEqual(['/ip4/192.168.1.10/tcp/18181/ws/p2p/' + service.txt.peer]);
    for (const address of ['127.0.0.1', '0.0.0.0', '8.8.8.8', '192.168.01.2']) expect(parseLanService({ ...service, addresses: [address] })).toBeUndefined();
    expect(parseLanService({ ...service, port: 65536 })).toBeUndefined();
    expect(parseLanService({ ...service, txt: { ...service.txt, peer: '../peer' } })).toBeUndefined();
  });

  it('discovers peers only in the foreground and removes stale native callbacks', async () => {
    const connect = jest.fn().mockResolvedValue(undefined);
    const discovery = new MobileLanDiscovery(connect);
    discovery.start();
    await flush();
    expect(mockScan).toHaveBeenCalledWith(expect.objectContaining({ type: 'memeloop', implType: 'NSD' }));
    mockEvents.get('resolved')?.(service);
    expect(connect).toHaveBeenCalledTimes(1);
    const stale = mockEvents.get('resolved');
    mockAppStateListeners[0]('background');
    expect(mockStop).toHaveBeenCalledTimes(1);
    stale?.(service);
    jest.advanceTimersByTime(60_000);
    expect(connect).toHaveBeenCalledTimes(1);
    mockAppStateListeners[0]('active');
    await flush();
    expect(mockScan).toHaveBeenCalledTimes(2);
    discovery.stop();
    expect(mockRemove).toHaveBeenCalledTimes(2);
  });

  it('reports missing native modules and denied permission without dialing', async () => {
    const connect = jest.fn();
    delete mockNativeModules.RNZeroconf;
    const missing = new MobileLanDiscovery(connect);
    missing.start();
    await flush();
    expect(missing.getStatus()).toBe('unavailable');
    missing.stop();
    mockNativeModules.RNZeroconf = {};
    mockPermission.mockResolvedValue('denied');
    const denied = new MobileLanDiscovery(connect);
    denied.start();
    await flush();
    expect(denied.getStatus()).toBe('denied');
    expect(mockScan).not.toHaveBeenCalled();
    denied.stop();
  });

  it('accepts the Android API 31 single-address shape and reports connection failure', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const connect = jest.fn().mockRejectedValue(new Error('connection timeout'));
    const forget = jest.fn();
    const discovery = new MobileLanDiscovery(connect, forget);
    discovery.start();
    await flush();
    const androidService = { ...service, host: 'tidgi-desktop.local.', fullName: 'tidgi-desktop.local._memeloop._tcp.', txt: { ...service.txt, name: 'LAN Desktop' } };
    mockEvents.get('resolved')?.(androidService);
    await flush();
    expect(connect).toHaveBeenCalledWith(expect.objectContaining({ displayName: 'LAN Desktop', multiaddrs: ['/ip4/192.168.1.10/tcp/18181/ws/p2p/' + service.txt.peer] }));
    expect(discovery.getStatus()).toBe('connection-error');
    mockEvents.get('remove')?.(service.name);
    expect(forget).toHaveBeenCalledWith(service.txt.peer);
    discovery.stop();
    warn.mockRestore();
  });

  it('does not start a scan if permission completes after stop', async () => {
    let resolve!: (status: string) => void;
    mockPermission.mockReturnValue(
      new Promise<string>(done => {
        resolve = done;
      }),
    );
    const discovery = new MobileLanDiscovery(jest.fn());
    discovery.start();
    discovery.stop();
    resolve('granted');
    await flush();
    expect(mockScan).not.toHaveBeenCalled();
  });
});
