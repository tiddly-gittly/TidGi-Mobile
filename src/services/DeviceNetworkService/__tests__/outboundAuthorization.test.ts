jest.mock('../lanDiscovery', () => ({ MobileLanDiscovery: jest.fn().mockImplementation(() => ({ start: jest.fn(), stop: jest.fn() })) }));
jest.mock('../../AgentLoopService/localModelAccounts', () => ({}));
jest.mock('../../ExternalAPIService/config', () => ({}));
import type { DeviceConnectionGrant, TrustedDeviceRecord } from 'memeloop/device-network';
import { AGENT_DEVICE_RPC_METHODS, ARTIFACT_STREAM_PROTOCOL } from 'memeloop/device-network/portable';

const mockValues = new Map<string, string>();
const mockTrusted = new Map<string, TrustedDeviceRecord>();
const mockCreateGrant = jest.fn<Promise<DeviceConnectionGrant>, [unknown]>();
const mockSync = jest.fn(() => Promise.resolve({ ok: true, complete: true }));
const mockRpc = jest.fn(() => Promise.resolve({ ok: true }));
const mockStream = jest.fn(() => Promise.resolve({ stream: 'connected' }));
const mockConnectPaired = jest.fn<Promise<{ peerId: string; multiaddrs: string[] }>, [string, unknown]>();
const mockRequestPairing = jest.fn(() => Promise.resolve({ sessionId: 'pending', status: 'pending' }));
const mockIdentity = {
  peerId: 'phone',
  publicKeyMultibase: 'public-phone',
  privateKeyRef: 'libp2p-raw-seed',
  privateKeyRawSeedBase64Url: 'seed-phone',
  deviceName: 'Phone',
  platform: 'mobile',
  createdAt: 1,
};

jest.mock('expo-secure-store', () => ({
  getItemAsync: (key: string) => Promise.resolve(mockValues.get(key) ?? null),
  setItemAsync: (key: string, value: string) => {
    mockValues.set(key, value);
    return Promise.resolve();
  },
  deleteItemAsync: (key: string) => {
    mockValues.delete(key);
    return Promise.resolve();
  },
}));
jest.mock('expo-crypto', () => ({ randomUUID: () => 'uuid' }));
jest.mock('expo-application', () => ({ getAndroidId: () => 'android-scoped-id' }));
jest.mock('react-native', () => ({ Platform: { OS: 'android' } }));
jest.mock('../../../store/workspace', () => ({ useWorkspaceStore: { getState: () => ({ workspaces: [] }) } }));
jest.mock('../../AgentStorageService', () => ({ mobileAgentStorage: {} }));
jest.mock('../cloudCoordinator', () => ({
  createMobileCloudConnectionCoordinator: () => ({
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    setConfiguration: () => Promise.resolve(),
  }),
}));
jest.mock('memeloop/device-network', () => ({
  ...jest.requireActual<typeof import('memeloop/device-network')>('memeloop/device-network'),
  CloudDeviceFetchClient: jest.fn(() => ({ createConnectionGrant: (input: unknown) => mockCreateGrant(input) })),
}));
jest.mock('@memeloop/libp2p/browser', () => ({
  WIKI_GIT_PROTOCOL: '/memeloop/wiki-git/1.0.0',
  createDeviceIdentity: () => Promise.resolve(mockIdentity),
  signDeviceIdentityPayload: () => Promise.resolve('signature'),
  CloudDeviceAuthorizer: jest.fn(),
  Libp2pDeviceNetworkService: jest.fn(() => ({
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    getTrustedDevice: (peerId: string) => mockTrusted.get(peerId),
    listDevices: () => Promise.resolve([]),
    listCloudDeviceAddressPeerIds: () => [],
    syncWithDevice: mockSync,
    sendRpc: mockRpc,
    openStream: mockStream,
    connectLocalPairedDevice: mockConnectPaired,
    requestLocalPairing: mockRequestPairing,
  })),
}), { virtual: true });

import { DeviceNetworkService } from '../index';
import { createMobileModelSharing } from '../modelSharing';

function trusted(peerId: string, trustMode: TrustedDeviceRecord['trustMode']): TrustedDeviceRecord {
  return { peerId, publicKeyMultibase: 'public-' + peerId, deviceName: peerId, platform: 'desktop', trustMode, createdAt: 1 };
}
function grant(expiresAt: number): DeviceConnectionGrant {
  return {
    issuer: 'memeloop-cloud',
    accountId: 'test-account',
    subjectPeerId: 'phone',
    allowedPeerIds: ['cloud-peer'],
    protocols: ['/memeloop/sync/2.0.0'],
    conversationScope: { mode: 'all' },
    definitionScope: { mode: 'none' },
    rpcMethodScope: { mode: 'none' },
    issuedAt: 1,
    expiresAt,
    signature: 'test-signature',
  };
}
let service: DeviceNetworkService;
it('remembers a one-click introduction and reconnects the direct intermediary before a bare circuit', async () => {
  const route = '/p2p/desktop/p2p-circuit/p2p/worker';
  const direct = '/ip4/192.168.1.8/tcp/9000/ws/p2p/desktop';
  const worker = trusted('worker', 'local-pairing');
  const desktop = { ...trusted('desktop', 'local-pairing'), multiaddrs: [direct] };
  mockTrusted.set('worker', worker);
  mockTrusted.set('desktop', desktop);
  mockRequestPairing.mockResolvedValueOnce({
    sessionId: 'introduced',
    status: 'accepted',
    ...{
      remotePeerId: 'worker',
      remotePublicKeyMultibase: worker.publicKeyMultibase,
      remoteMultiaddrs: [route],
    },
  });
  await service.requestLocalPairing('worker', { multiaddrs: [route] });
  expect(JSON.parse(mockValues.get('device_network_addresses_worker')!)).toEqual([route]);
  await service.stop();
  mockValues.set('device_network_trusted_devices_v2', JSON.stringify({ epoch: 'test', generation: 1, records: [worker, desktop] }));
  mockConnectPaired.mockResolvedValue({ peerId: 'worker', multiaddrs: [route] });
  await service.start();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(mockConnectPaired).toHaveBeenNthCalledWith(1, 'desktop', expect.objectContaining({ multiaddrs: [direct] }));
  expect(mockConnectPaired).toHaveBeenNthCalledWith(2, 'worker', expect.objectContaining({ multiaddrs: [route] }));
  expect(mockRequestPairing).toHaveBeenCalledTimes(1);
});
beforeEach(() => {
  jest.clearAllMocks();
  mockValues.clear();
  mockTrusted.clear();
  mockCreateGrant.mockReset();
  mockConnectPaired.mockReset();
  service = new DeviceNetworkService();
});
afterEach(async () => {
  await service.stop();
  jest.restoreAllMocks();
});
async function configureCloud() {
  await service.configureCloud({ cloudUrl: 'https://cloud.example.test', accessToken: 'synthetic-token' });
  await service.start();
}

describe('outbound local and Cloud authorization parity', () => {
  it('never uses a cloud grant for artifact streams or fallback attachment uploads', async () => {
    await configureCloud();
    mockTrusted.set('cloud', trusted('cloud', 'cloud-account'));
    mockTrusted.set('desktop', trusted('desktop', 'local-pairing'));
    mockTrusted.set('revoked', { ...trusted('revoked', 'local-pairing'), revokedAt: 1 });
    const upload = { conversationId: 'chat', requestId: 'begin-file', filename: 'test.png', mimeType: 'image/png', totalBytes: 8 };
    for (const peer of ['unknown', 'cloud', 'revoked']) {
      await expect(service.openStream(peer, ARTIFACT_STREAM_PROTOCOL)).rejects.toThrow('device_not_trusted');
      await expect(service.sendRpc(peer, AGENT_DEVICE_RPC_METHODS.beginAttachmentUpload, upload)).rejects.toThrow('device_not_trusted');
    }
    await expect(service.openStream('desktop', ARTIFACT_STREAM_PROTOCOL, { presentedGrant: grant(Date.now() + 10_000) })).rejects.toThrow('device_not_trusted');
    await expect(service.openStream('desktop', ARTIFACT_STREAM_PROTOCOL)).resolves.toEqual({ stream: 'connected' });
    await expect(service.sendRpc('desktop', AGENT_DEVICE_RPC_METHODS.beginAttachmentUpload, upload)).resolves.toEqual({ ok: true });
    expect(mockCreateGrant).not.toHaveBeenCalled();
  });
  it('binds model sharing to a specific local pairing, persists consent and revokes active streams', async () => {
    const sharing = createMobileModelSharing(peerId => mockTrusted.get(peerId));
    const revoke = jest.spyOn(sharing.handler, 'revoke');
    mockTrusted.set('desktop', trusted('desktop', 'local-pairing'));
    mockTrusted.set('cloud', trusted('cloud', 'cloud-account'));
    expect(await sharing.isSharedWith('desktop')).toBe(false);
    await expect(sharing.setSharedWith('cloud', true)).rejects.toThrow('model_sharing_requires_local_trust');
    await sharing.setSharedWith('desktop', true);
    const restarted = createMobileModelSharing(peerId => mockTrusted.get(peerId));
    expect(await restarted.isSharedWith('desktop')).toBe(true);
    mockTrusted.set('desktop', { ...trusted('desktop', 'local-pairing'), createdAt: 2 });
    expect(await restarted.isSharedWith('desktop')).toBe(false);
    await sharing.setSharedWith('desktop', true);
    await sharing.setSharedWith('desktop', false);
    expect(revoke).toHaveBeenCalledWith('desktop');
    expect(await restarted.isSharedWith('desktop')).toBe(false);
  });
  it('persists the successful paired route and retained LAN path without requesting another pairing or Cloud grant', async () => {
    await configureCloud();
    mockTrusted.set('desktop', trusted('desktop', 'local-pairing'));
    const lan = '/ip4/192.168.1.8/tcp/9000/ws/p2p/desktop';
    const tailnet = '/ip4/100.64.1.8/tcp/9000/ws/p2p/desktop';
    mockValues.set('device_network_addresses_desktop', JSON.stringify([lan.replace('/p2p/desktop', '')]));
    mockConnectPaired.mockResolvedValueOnce({ peerId: 'desktop', multiaddrs: [tailnet, lan] });
    await service.connectDeviceAddress('desktop', { multiaddrs: [tailnet] });
    expect(mockConnectPaired).toHaveBeenCalledWith('desktop', { multiaddrs: [tailnet], retainedMultiaddrs: [lan], signal: undefined });
    expect(JSON.parse(mockValues.get('device_network_addresses_desktop')!)).toEqual([tailnet, lan]);
    expect(mockRequestPairing).not.toHaveBeenCalled();
    expect(mockCreateGrant).not.toHaveBeenCalled();
    mockConnectPaired.mockRejectedValueOnce(new Error('route-unreachable'));
    await expect(service.connectDeviceAddress('desktop', { multiaddrs: [lan] })).rejects.toThrow('route-unreachable');
    expect(JSON.parse(mockValues.get('device_network_addresses_desktop')!)).toEqual([tailnet, lan]);
  });

  it.each(['unknown', 'cloud-account', 'revoked'] as const)('retains normal confirmation for %s address entry', async state => {
    await service.start();
    if (state !== 'unknown') {
      mockTrusted.set('desktop', { ...trusted('desktop', state === 'cloud-account' ? 'cloud-account' : 'local-pairing'), ...(state === 'revoked' ? { revokedAt: 1 } : {}) });
    }
    const multiaddrs = ['/ip4/100.64.1.8/tcp/9000/ws/p2p/desktop'];
    await service.connectDeviceAddress('desktop', { multiaddrs });
    expect(mockRequestPairing).toHaveBeenCalledWith('desktop', { multiaddrs });
    expect(mockConnectPaired).not.toHaveBeenCalled();
    expect(mockValues.get('device_network_addresses_desktop')).toBeUndefined();
  });
  it('validates registered workspace calls before grant issuance and scopes grants to the selected method', async () => {
    await configureCloud();
    mockTrusted.set('cloud-peer', trusted('cloud-peer', 'cloud-account'));
    await expect(service.sendRpc('cloud-peer', 'tidgi.workspaces.list', { version: 2 })).rejects.toThrow('workspace_rpc_invalid_request');
    await expect(service.sendRpc('cloud-peer', 'tidgi.workspaces.unknown', {})).rejects.toThrow('rpc_method_not_found');
    expect(mockCreateGrant).not.toHaveBeenCalled();
    expect(mockRpc).not.toHaveBeenCalled();
    mockCreateGrant.mockResolvedValueOnce(grant(Date.now() + 120_000));
    await expect(service.sendRpc('cloud-peer', 'tidgi.workspaces.getImportData', { version: 1, workspaceId: 'wiki' })).resolves.toEqual({ ok: true });
    expect(mockCreateGrant).toHaveBeenCalledWith({
      subjectPeerId: 'phone',
      allowedPeerIds: ['cloud-peer'],
      protocols: ['/memeloop/rpc/2.0.0'],
      rpcMethodScope: { mode: 'ids', ids: ['tidgi.workspaces.getImportData'] },
      conversationScope: { mode: 'none' },
      definitionScope: { mode: 'none' },
    });
  });
  it('routes Wiki web RPC only to locally paired peers, with no cloud grant', async () => {
    await configureCloud();
    mockTrusted.set('cloud-peer', trusted('cloud-peer', 'cloud-account'));
    mockTrusted.set('desktop', trusted('desktop', 'local-pairing'));
    const method = 'memeloop.wiki.request';
    const request = { workspaceId: 'wiki', method: 'GET', path: '/status' };
    const signal = new AbortController().signal;
    await expect(service.sendRpc('cloud-peer', method, request)).rejects.toThrow('device_not_trusted');
    await expect(service.sendRpc('desktop', method, { ...request, path: '//other' })).rejects.toThrow('invalid_wiki_request');
    expect(mockRpc).not.toHaveBeenCalled();
    await service.sendRpc('desktop', method, request, { signal });
    expect(mockRpc).toHaveBeenCalledWith('desktop', method, request, { signal });
    expect(mockCreateGrant).not.toHaveBeenCalled();
  });

  it('requires a local pairing before a Wiki Git read, without requesting an account grant', async () => {
    await configureCloud();
    mockTrusted.set('cloud-peer', trusted('cloud-peer', 'cloud-account'));
    const protocol = '/memeloop/wiki-git/1.0.0';
    await expect(service.openStream('cloud-peer', protocol)).rejects.toThrow('wiki_git_local_pairing_required');
    expect(mockStream).not.toHaveBeenCalled();
    mockTrusted.set('desktop', trusted('desktop', 'local-pairing'));
    await expect(service.openStream('desktop', protocol)).resolves.toEqual({ stream: 'connected' });
    expect(mockCreateGrant).not.toHaveBeenCalled();
  });

  it('keeps locally paired sync, RPC and streams independent of a configured but unavailable Cloud', async () => {
    await configureCloud();
    mockTrusted.set('desktop', trusted('desktop', 'local-pairing'));
    mockCreateGrant.mockRejectedValue(new Error('cloud-offline'));
    const signal = new AbortController().signal;

    await expect(service.syncWithDevice('desktop', { conversationIds: ['conversation'], signal })).resolves.toMatchObject({ ok: true });
    await expect(service.sendRpc('desktop', 'memeloop.agent.getDefinitions', {}, { signal })).resolves.toEqual({ ok: true });
    await expect(service.openStream('desktop', '/memeloop/sync/2.0.0', { signal })).resolves.toEqual({ stream: 'connected' });

    expect(mockCreateGrant).not.toHaveBeenCalled();
    expect(mockSync).toHaveBeenCalledWith('desktop', { conversationIds: ['conversation'], signal, presentedGrant: undefined });
    expect(mockRpc).toHaveBeenCalledWith('desktop', 'memeloop.agent.getDefinitions', {}, { signal, presentedGrant: undefined });
    expect(mockStream).toHaveBeenCalledWith('desktop', '/memeloop/sync/2.0.0', { signal, presentedGrant: undefined });
  });

  it.each(['sync', 'rpc', 'stream'] as const)('fails closed for Cloud-account %s when grant issuance fails', async operation => {
    await configureCloud();
    mockTrusted.set('cloud-peer', trusted('cloud-peer', 'cloud-account'));
    const offline = new Error('cloud-offline');
    mockCreateGrant.mockRejectedValue(offline);
    const request = operation === 'sync'
      ? service.syncWithDevice('cloud-peer')
      : operation === 'rpc'
      ? service.sendRpc('cloud-peer', 'memeloop.agent.getDefinitions', {})
      : service.openStream('cloud-peer', '/memeloop/sync/2.0.0');
    await expect(request).rejects.toMatchObject({ message: 'device_cloud_grant_unavailable:cloud-peer', cause: offline });
    expect(mockCreateGrant).toHaveBeenCalledTimes(1);
    expect(mockSync).not.toHaveBeenCalled();
    expect(mockRpc).not.toHaveBeenCalled();
    expect(mockStream).not.toHaveBeenCalled();
  });

  it('does not downgrade persisted Cloud-account trust when no Cloud client is configured', async () => {
    await service.start();
    mockTrusted.set('cloud-peer', trusted('cloud-peer', 'cloud-account'));
    await expect(service.syncWithDevice('cloud-peer')).rejects.toThrow('device_cloud_grant_unavailable:cloud-peer');
    expect(mockSync).not.toHaveBeenCalled();
  });

  it('passes a scoped, current Cloud grant and refreshes after expiry instead of falling back', async () => {
    await configureCloud();
    mockTrusted.set('cloud-peer', trusted('cloud-peer', 'cloud-account'));
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    const signedGrant = { ...grant(61_000), conversationScope: { mode: 'ids' as const, ids: ['a', 'b'] } };
    mockCreateGrant.mockResolvedValueOnce(signedGrant);
    await service.syncWithDevice('cloud-peer', { conversationIds: ['b', 'a', 'a'] });
    expect(mockCreateGrant).toHaveBeenCalledWith({
      subjectPeerId: 'phone',
      allowedPeerIds: ['cloud-peer'],
      protocols: ['/memeloop/sync/2.0.0'],
      conversationScope: { mode: 'ids', ids: ['a', 'b'] },
      definitionScope: { mode: 'none' },
      rpcMethodScope: { mode: 'none' },
    });
    expect(mockSync).toHaveBeenLastCalledWith('cloud-peer', { conversationIds: ['b', 'a', 'a'], presentedGrant: signedGrant });
    now.mockReturnValue(62_000);
    mockCreateGrant.mockRejectedValueOnce(new Error('cloud-offline'));
    await expect(service.syncWithDevice('cloud-peer', { conversationIds: ['a', 'b'] })).rejects.toThrow('device_cloud_grant_unavailable');
    expect(mockCreateGrant).toHaveBeenCalledTimes(2);
    expect(mockSync).toHaveBeenCalledTimes(1);
  });

  it('checks current trust before reusing a cached grant when a peer is explicitly paired locally', async () => {
    await configureCloud();
    mockTrusted.set('cloud-peer', trusted('cloud-peer', 'cloud-account'));
    mockCreateGrant.mockResolvedValueOnce(grant(Date.now() + 120_000));
    await service.syncWithDevice('cloud-peer');
    mockTrusted.set('cloud-peer', trusted('cloud-peer', 'local-pairing'));
    mockCreateGrant.mockRejectedValue(new Error('cloud-offline'));
    await service.syncWithDevice('cloud-peer');
    expect(mockCreateGrant).toHaveBeenCalledTimes(1);
    expect(mockSync).toHaveBeenLastCalledWith('cloud-peer', { presentedGrant: undefined });
  });
});
