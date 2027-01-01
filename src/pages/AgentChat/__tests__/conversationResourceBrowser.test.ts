import { webcrypto } from 'node:crypto';
import { deviceNetworkService } from '../../../services/DeviceNetworkService';
import { childPath, localWikis, remoteResourceBrowser } from '../conversationResourceBrowser';

jest.mock('../../../services/DeviceNetworkService/lanDiscovery', () => ({ MobileLanDiscovery: jest.fn() }));
jest.mock('../../../services/DeviceNetworkService/cloudCoordinator', () => ({ createMobileCloudConnectionCoordinator: jest.fn() }));
jest.mock('../../../services/AgentLoopService/localModelAccounts', () => ({}));
jest.mock('../../../services/ExternalAPIService/config', () => ({}));
jest.mock('../../../services/AgentStorageService', () => ({ mobileAgentStorage: {} }));
jest.mock('../../../store/workspace', () => ({ useWorkspaceStore: { getState: () => ({ workspaces: [] }) } }));
jest.mock('@memeloop/libp2p/browser', () => ({}), { virtual: true });
jest.mock('expo-crypto', () => ({ randomUUID: () => 'uuid' }));
jest.mock('expo-secure-store', () => ({}));
jest.mock('expo-application', () => ({}));
jest.mock('react-native', () => ({ Platform: { OS: 'android' } }));

const send = jest.fn<Promise<unknown>, [string, string, { requestId: string }, { signal: AbortSignal }]>();
const getTrustedDevice = jest.fn<{ peerId: string; trustMode: string } | undefined, [string]>();
const method = 'memeloop.scriptTools.call';
function reply(value: unknown) {
  send.mockImplementationOnce((_peer, _method, input) => Promise.resolve({ version: 1, method, requestId: input.requestId, value }));
}

beforeEach(() => {
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto });
  Object.assign(deviceNetworkService, { started: true, core: { getTrustedDevice, sendRpc: send } });
  getTrustedDevice.mockImplementation(peerId => ({ peerId, trustMode: 'local-pairing' }));
  send.mockReset();
});

it('lists registered main Wikis using local identities only', () => {
  const main = { id: 'notes', name: 'Notes', wikiFolderLocation: '/private', syncedServers: [], remoteSource: { peerId: 'remote', workspaceId: 'another' } };
  expect(localWikis([
    main,
    { ...main, type: 'wiki', id: 'sub', isSubWiki: true },
    { id: 'url', name: 'Site', type: 'webpage', uri: 'https://example.org' },
  ], 'phone')).toEqual([{ type: 'wiki', nodeId: 'phone', workspaceId: 'notes', name: 'Notes' }]);
});

it('uses the upstream client and sends registered script calls through the paired Mobile route without a cloud grant', async () => {
  const controller = new AbortController();
  const browser = remoteResourceBrowser('chat', 'phone', 'laptop', controller.signal);
  reply({ workspaces: [{ workspaceId: 'notes', title: 'Work' }] });
  reply({ path: 'D:\\', parent: null, folders: ['项目'], offset: 0, nextOffset: 1 });
  reply({ path: 'D:\\', parent: null, folders: ['Notes'], offset: 1 });
  await expect(browser.wikis()).resolves.toEqual([{ type: 'wiki', nodeId: 'laptop', workspaceId: 'notes', name: 'Work' }]);
  const root = await browser.folders();
  expect(childPath(root.path, root.folders[0])).toBe('D:\\项目');
  expect(childPath('/home', 'docs')).toBe('/home/docs');
  await browser.folders(root.path, root.nextOffset);
  const shared = { conversationId: 'chat', version: 1 };
  expect(send.mock.calls.map(([, , { requestId, ...input }]) => {
    expect(requestId).toBeTruthy();
    return input;
  })).toEqual([
    { ...shared, name: 'wiki-list', args: {} },
    { ...shared, name: 'folder-list', args: {} },
    { ...shared, name: 'folder-list', args: { path: 'D:\\', offset: 1 } },
  ]);
  for (const [peerId, sentMethod, , options] of send.mock.calls) {
    expect(peerId).toBe('laptop');
    expect(sentMethod).toBe(method);
    expect(options).toEqual({ signal: controller.signal });
  }
});

it('requires a local pairing before and after transport, even for direct calls to sendRpc', async () => {
  const input = { version: 1, requestId: 'request', conversationId: 'chat', name: 'wiki-list', args: {} };
  getTrustedDevice.mockReturnValueOnce({ peerId: 'peer', trustMode: 'cloud-account' });
  await expect(deviceNetworkService.sendRpc('peer', method, input)).rejects.toThrow('device_not_trusted');
  await expect(deviceNetworkService.sendRpc('peer', method, { ...input, version: 2 })).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  send.mockImplementationOnce(() => {
    getTrustedDevice.mockReturnValueOnce(undefined);
    return Promise.resolve({ version: 1, method, requestId: 'request', value: {} });
  });
  await expect(deviceNetworkService.sendRpc('peer', method, input)).rejects.toThrow('device_not_trusted');
});

it('rejects stale, invalid and cancelled responses without substituting local resources', async () => {
  const controller = new AbortController();
  const browser = remoteResourceBrowser('chat', 'phone', 'peer', controller.signal);
  send.mockResolvedValueOnce({ version: 1, method, requestId: 'other', value: { workspaces: [] } });
  await expect(browser.wikis()).rejects.toThrow('invalid_script_tools_response');
  reply({ workspaces: [{ workspaceId: 'missing-title' }] });
  await expect(browser.wikis()).rejects.toThrow('invalid_remote_wiki');
  reply({ path: '/other', parent: '/', folders: [], offset: 1 });
  await expect(browser.folders('/work', 1)).rejects.toThrow('invalid_remote_folder_page');
  send.mockImplementationOnce(() => {
    controller.abort();
    return Promise.resolve({});
  });
  await expect(browser.wikis()).rejects.toThrow();
});
