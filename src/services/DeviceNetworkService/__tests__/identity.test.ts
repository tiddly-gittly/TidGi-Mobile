jest.mock('../lanDiscovery', () => ({ MobileLanDiscovery: jest.fn().mockImplementation(() => ({ start: jest.fn(), stop: jest.fn() })) }));
jest.mock('../../AgentLoopService/localModelAccounts', () => ({}));
jest.mock('../../ExternalAPIService/config', () => ({}));
const mockSecureValues = new Map<string, string>();
const mockGetItem = jest.fn((key: string) => Promise.resolve(mockSecureValues.get(key) ?? null));
const mockSetItem = jest.fn((key: string, value: string) => {
  mockSecureValues.set(key, value);
  return Promise.resolve();
});
const mockCoreStart = jest.fn(() => Promise.resolve());
const mockRequestLocalPairing = jest.fn(() => Promise.resolve({ sessionId: 'pending-session', status: 'pending' }));
const mockMultiaddrs = jest.fn<string[], []>(() => []);
const mockCoreStop = jest.fn(() => Promise.resolve());
const mockPairingSessions = jest.fn();
const mockAcceptPairing = jest.fn(() => Promise.resolve());
const mockRemoveTrustedDevice = jest.fn(() => Promise.resolve());
const mockCreateIdentity = jest.fn();
const mockSignIdentity = jest.fn();
const mockTrustedDevice = jest.fn();

jest.mock('expo-secure-store', () => ({
  deleteItemAsync: (key: string) => Promise.resolve(mockSecureValues.delete(key)),
  getItemAsync: (key: string) => mockGetItem(key),
  setItemAsync: (key: string, value: string) => mockSetItem(key, value),
}));
jest.mock('expo-application', () => ({ getAndroidId: () => 'android-scoped-id' }));
jest.mock('react-native', () => ({ Platform: { OS: 'android' } }));
jest.mock('expo-crypto', () => ({
  randomUUID: () => 'secure-uuid',
  CryptoDigestAlgorithm: { SHA256: 'sha256' },
  digestStringAsync: (algorithm: string, text: string) =>
    Promise.resolve(jest.requireActual<typeof import('node:crypto')>('node:crypto').createHash(algorithm).update(text).digest('hex')),
}));
jest.mock('expo-sqlite', () => ({ openDatabaseAsync: jest.fn() }));
jest.mock('expo-file-system', () => ({
  Directory: jest.fn(() => ({ exists: true, create: jest.fn() })),
  File: jest.fn(),
  Paths: { document: { uri: '/tmp/doc/' }, cache: { uri: '/tmp/cache/' } },
}));
jest.mock('@memeloop/libp2p/browser', () => {
  return {
    CloudDeviceAuthorizer: jest.fn(),
    Libp2pDeviceNetworkService: jest.fn().mockImplementation(() => ({
      start: mockCoreStart,
      getMultiaddrs: mockMultiaddrs,
      listDevices: () => Promise.resolve([]),
      getTrustedDevice: mockTrustedDevice,
      connectLocalPairedDevice: jest.fn(),
      requestLocalPairing: mockRequestLocalPairing,
      stop: mockCoreStop,
      listPairingSessions: mockPairingSessions,
      acceptPairing: mockAcceptPairing,
      removeTrustedDevice: mockRemoveTrustedDevice,
    })),
    createDeviceIdentity: (...arguments_: unknown[]) => mockCreateIdentity(...arguments_) as Promise<RawSeedDeviceIdentity>,
    createSignedDevicePairingInvite: jest.fn(),
    parseVerifiedDevicePairingInvite: jest.fn(),
    signDeviceBinding: jest.fn(),
    signDeviceIdentityPayload: (...arguments_: unknown[]) => mockSignIdentity(...arguments_) as Promise<string>,
  };
}, { virtual: true });

import { Libp2pDeviceNetworkService, type RawSeedDeviceIdentity } from '@memeloop/libp2p/browser';
import { AGENT_DEVICE_RPC_METHODS } from 'memeloop/device-network';

import { mobileAgentStorage } from '../../AgentStorageService';
import { mobileProfile, profileMethod } from '../deviceProfile';
import { DeviceNetworkService, validateMobileIdentity } from '../index';

const IDENTITY_KEY = 'device_network_identity_v1';

function storedIdentity(identity: RawSeedDeviceIdentity): string {
  return JSON.stringify({
    peerId: identity.peerId,
    publicKeyMultibase: identity.publicKeyMultibase,
    encryptedPrivateKey: identity.privateKeyRawSeedBase64Url,
    deviceName: identity.deviceName,
    platform: identity.platform,
    createdAt: identity.createdAt,
  });
}

describe('Mobile device identity persistence', () => {
  let validIdentity: RawSeedDeviceIdentity;

  beforeEach(() => {
    jest.clearAllMocks();
    mockTrustedDevice.mockReturnValue({ trustMode: 'local-pairing', publicKeyMultibase: 'z-desktop' });
    mockSecureValues.clear();
    mockGetItem.mockReset();
    mockGetItem.mockImplementation((key: string) => Promise.resolve(mockSecureValues.get(key) ?? null));
    mockSetItem.mockReset();
    mockSetItem.mockImplementation((key: string, value: string) => {
      mockSecureValues.set(key, value);
      return Promise.resolve();
    });
    mockCreateIdentity.mockReset();
    mockSignIdentity.mockReset();
    mockSignIdentity.mockImplementation((input: { identity: RawSeedDeviceIdentity }) => {
      if (
        input.identity.privateKeyRawSeedBase64Url.includes('corrupt') ||
        input.identity.peerId.includes('mismatch') ||
        input.identity.publicKeyMultibase.includes('mismatch')
      ) throw new Error('device_identity_mismatch');
      return Promise.resolve('signature');
    });
    validIdentity = {
      peerId: 'peer-valid',
      publicKeyMultibase: 'z-public-valid',
      privateKeyRef: 'libp2p-raw-seed',
      privateKeyRawSeedBase64Url: 'seed-valid',
      createdAt: 1,
      deviceName: 'TidGi Mobile',
      platform: 'mobile',
    };
    mockCreateIdentity.mockResolvedValue(validIdentity);
  });

  it('keeps the device recognition hint stable per paired desktop and private across observers', async () => {
    const request = { method: profileMethod.method, parameters: null, remotePeerId: 'mac' };
    const profile = await mobileProfile(request);
    expect(profile).toHaveProperty('app', 'TidGi');
    expect(profile).toHaveProperty('fingerprint', expect.stringMatching(/^[a-f0-9]{64}$/));
    await expect(mobileProfile(request)).resolves.toEqual(profile);
    await expect(mobileProfile({ ...request, remotePeerId: 'windows' })).resolves.not.toEqual(profile);
  });

  it('only serves attachment ranges for paired peers and main conversations without exposing agent execution', async () => {
    const service = new DeviceNetworkService();
    const meta = jest.spyOn(mobileAgentStorage, 'getConversationMeta').mockResolvedValue(null);
    const referenced = jest.spyOn(mobileAgentStorage, 'conversationReferencesAttachment').mockResolvedValue(false);
    const read = jest.spyOn(mobileAgentStorage, 'getAttachment').mockResolvedValue(null);
    try {
      await service.start();
      const serviceOptions = jest.mocked(Libp2pDeviceNetworkService).mock.calls[0][0];
      const handler = serviceOptions.rpcHandler!;
      const provider = serviceOptions.artifactStream!;
      const parameters = { conversationId: 'conversation', contentHash: `sha256:${'a'.repeat(64)}`, offset: 0 };
      const signal = new AbortController().signal;
      const request = { method: AGENT_DEVICE_RPC_METHODS.getAttachmentChunk, remotePeerId: 'desktop', parameters, signal };
      const access = { remotePeerId: 'desktop', sessionId: parameters.conversationId, artifactId: parameters.contentHash, offset: 0, signal };
      for (const peer of [undefined, { trustMode: 'cloud-account' }, { trustMode: 'local-pairing', revokedAt: 1 }, { trustMode: 'local-pairing', locallyUnpaired: true }]) {
        mockTrustedDevice.mockReturnValue(peer);
        await expect(handler(request)).rejects.toThrow('device_not_trusted');
        await expect(service.sendRpc('desktop', request.method, parameters)).rejects.toThrow('device_not_trusted');
      }
      mockTrustedDevice.mockReturnValue({ trustMode: 'local-pairing' });
      await expect(handler({ ...request, presentedGrant: {} as never })).rejects.toThrow('device_not_trusted');
      await expect(handler({ ...request, method: AGENT_DEVICE_RPC_METHODS.runTurn })).rejects.toThrow();
      await expect(handler({ ...request, parameters: { ...parameters, offset: -1 } })).rejects.toThrow();
      expect(meta).not.toHaveBeenCalled();
      await expect(handler(request)).rejects.toThrow('rpc_resource_not_found');
      expect(referenced).not.toHaveBeenCalled();
      meta.mockResolvedValue({ isUserInitiated: true } as NonNullable<Awaited<ReturnType<typeof mobileAgentStorage.getConversationMeta>>>);
      await expect(handler(request)).rejects.toThrow('rpc_resource_not_found');
      expect(read).not.toHaveBeenCalled();
      referenced.mockResolvedValue(true);
      await expect(handler(request)).resolves.toEqual({ found: false });
      expect(read).toHaveBeenCalledWith(parameters.contentHash, { signal });
      const conversation = { isUserInitiated: true, conversationId: parameters.conversationId } as NonNullable<Awaited<ReturnType<typeof mobileAgentStorage.getConversationMeta>>>;
      meta.mockResolvedValue(conversation);
      read.mockResolvedValue({ contentHash: parameters.contentHash, filename: 'empty.txt', mimeType: 'text/plain', size: 0 });
      await expect(provider(access)).resolves.toMatchObject({ byteLength: 0 });
      mockTrustedDevice.mockReturnValue({ trustMode: 'cloud-account' });
      await expect(provider(access)).rejects.toThrow('device_not_trusted');
      mockTrustedDevice.mockReturnValue({ trustMode: 'local-pairing' });
      meta.mockResolvedValue({ ...conversation, isUserInitiated: false });
      await expect(provider(access)).resolves.toBeUndefined();
      meta.mockResolvedValue(conversation);
      referenced.mockResolvedValue(false);
      await expect(provider(access)).rejects.toThrow('rpc_resource_not_found');
    } finally {
      read.mockRestore();
      referenced.mockRestore();
      meta.mockRestore();
      await service.stop();
    }
  });

  it('accepts a valid identity and rejects corrupted or mismatched key material through the shared validator', async () => {
    await expect(validateMobileIdentity(validIdentity)).resolves.toBe(true);
    await expect(validateMobileIdentity({
      ...validIdentity,
      privateKeyRawSeedBase64Url: 'corrupt-seed',
    })).resolves.toBe(false);
    await expect(validateMobileIdentity({
      ...validIdentity,
      peerId: 'peer-mismatch',
    })).resolves.toBe(false);
    await expect(validateMobileIdentity({
      ...validIdentity,
      publicKeyMultibase: 'z-public-mismatch',
    })).resolves.toBe(false);
  });

  it('preserves the original credentials across validation failures and retries', async () => {
    mockSecureValues.set(
      IDENTITY_KEY,
      storedIdentity({
        ...validIdentity,
        privateKeyRawSeedBase64Url: 'corrupt-seed',
      }),
    );
    const service = new DeviceNetworkService();
    await expect(service.getLocalIdentity()).rejects.toThrow('invalid_device_identity');
    mockSecureValues.set(IDENTITY_KEY, storedIdentity(validIdentity));
    await expect(service.getLocalIdentity()).resolves.toMatchObject({ peerId: validIdentity.peerId });
    expect(mockCreateIdentity).not.toHaveBeenCalled();
    expect(mockSetItem).not.toHaveBeenCalled();
  });

  it('coalesces concurrent identity rebuilds into one read, derive and write', async () => {
    let releaseRead!: () => void;
    const readGate = new Promise<void>(resolve => {
      releaseRead = resolve;
    });
    mockGetItem.mockImplementation(async () => {
      await readGate;
      return null;
    });
    const service = new DeviceNetworkService();
    const first = service.getLocalIdentity();
    const second = service.getLocalIdentity();
    await Promise.resolve();
    expect(mockGetItem).toHaveBeenCalledTimes(1);
    releaseRead();

    await expect(Promise.all([first, second])).resolves.toEqual([validIdentity, validIdentity]);
    expect(mockCreateIdentity).toHaveBeenCalledTimes(1);
    expect(mockSetItem).toHaveBeenCalledTimes(1);
  });

  it('does not publish an in-memory identity when replacement persistence fails', async () => {
    mockSetItem.mockRejectedValueOnce(new Error('secure store unavailable'));
    const service = new DeviceNetworkService();

    await expect(service.getLocalIdentity()).rejects.toThrow('secure store unavailable');
    mockCreateIdentity.mockResolvedValueOnce({
      ...validIdentity,
      peerId: 'peer-retry',
      publicKeyMultibase: 'z-public-retry',
      privateKeyRawSeedBase64Url: 'seed-retry',
    });
    const retry = await service.getLocalIdentity();

    expect(mockCreateIdentity).toHaveBeenCalledTimes(2);
    expect(retry).toEqual(await mockCreateIdentity.mock.results[1]?.value);
  });

  it('keeps malformed stored data available for recovery', async () => {
    mockSecureValues.set(IDENTITY_KEY, '{');
    const service = new DeviceNetworkService();

    await expect(service.start()).rejects.toThrow('invalid_device_identity');
    expect(mockSecureValues.get(IDENTITY_KEY)).toBe('{');
    expect(mockCoreStart).not.toHaveBeenCalled();
  });

  it('closes failed startup transports before retrying', async () => {
    mockCoreStart.mockRejectedValueOnce(new Error('transport-failed'));
    const service = new DeviceNetworkService();
    await expect(service.start()).rejects.toThrow('transport-failed');
    expect(mockCoreStop).toHaveBeenCalledTimes(1);
    expect(service.canCreatePairingInvite()).toBe(false);
    await expect(service.start()).resolves.toBeUndefined();
    expect(mockCoreStart).toHaveBeenCalledTimes(2);
    await service.stop();
  });

  it('starts before dialing supported explicit addresses and never automatically accepts trust', async () => {
    const service = new DeviceNetworkService();
    await expect(service.requestLocalPairing('desktop', {
      multiaddrs: [
        '/ip4/192.168.1.8/tcp/9000',
        '/ip4/192.168.1.8/tcp/9001/ws',
      ],
    })).resolves.toMatchObject({ status: 'pending' });
    expect(mockCoreStart).toHaveBeenCalledTimes(1);
    expect(mockRequestLocalPairing).toHaveBeenCalledWith('desktop', { multiaddrs: ['/ip4/192.168.1.8/tcp/9001/ws'] });
    expect(mockAcceptPairing).not.toHaveBeenCalled();
    mockMultiaddrs.mockReturnValueOnce(['/p2p-circuit']);
    expect(service.canCreatePairingInvite()).toBe(false);
    mockMultiaddrs.mockReturnValueOnce(['/dns4/relay.example.com/tcp/443/wss/p2p/relay/p2p-circuit/p2p/phone']);
    expect(service.canCreatePairingInvite()).toBe(true);
    await service.stop();
  });

  it('reconnects to an accepted peer after restart and forgets its addresses when removed', async () => {
    const peerId = 'paired-desktop';
    const addresses = [
      '/ip4/192.168.1.5/tcp/32562',
      '/ip4/192.168.1.5/tcp/32563/ws',
      `/dns4/desktop.example.com/tcp/443/wss/p2p/${peerId}`,
      '/dns4/relay.example.com/tcp/443/wss/p2p/relay/p2p-circuit',
      '/dns4/other.example.com/tcp/443/wss/p2p/other',
    ];
    mockPairingSessions.mockResolvedValue([{
      sessionId: 'pairing-session',
      remotePeerId: peerId,
      remotePublicKeyMultibase: 'z-desktop',
      remoteMultiaddrs: addresses,
    }]);
    const service = new DeviceNetworkService();
    await service.start();
    await service.acceptPairing('pairing-session');
    expect(mockAcceptPairing).toHaveBeenCalledWith('pairing-session');
    expect(JSON.parse(mockSecureValues.get(`device_network_addresses_${peerId}`)!)).toEqual([
      `${addresses[1]}/p2p/${peerId}`,
      addresses[2],
      `${addresses[3]}/p2p/${peerId}`,
    ]);
    // The shared network core persists trust when both peers accept.
    mockSecureValues.set(
      'device_network_trusted_devices_v2',
      JSON.stringify({
        epoch: 'accepted',
        generation: 0,
        records: [{
          peerId,
          publicKeyMultibase: 'z-desktop',
          deviceName: 'Desktop',
          platform: 'desktop',
          trustMode: 'local-pairing',
          createdAt: 1,
        }],
      }),
    );
    await service.stop();

    const restarted = new DeviceNetworkService();
    await restarted.start();
    expect(Libp2pDeviceNetworkService).toHaveBeenLastCalledWith(expect.objectContaining({
      bootstrapMultiaddrs: [
        `/ip4/192.168.1.5/tcp/32563/ws/p2p/${peerId}`,
        `/dns4/desktop.example.com/tcp/443/wss/p2p/${peerId}`,
        `/dns4/relay.example.com/tcp/443/wss/p2p/relay/p2p-circuit/p2p/${peerId}`,
      ],
    }));
    await restarted.removeTrustedDevice(peerId);
    expect(mockRemoveTrustedDevice).toHaveBeenCalledWith(peerId);
    expect(mockSecureValues.has(`device_network_addresses_${peerId}`)).toBe(false);
    await restarted.stop();
  });
});
