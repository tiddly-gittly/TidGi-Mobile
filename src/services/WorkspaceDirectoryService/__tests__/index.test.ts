const mockDevices = [{ peerId: 'paired-desktop', platform: 'desktop', trusted: true }];
const mockRpc = jest.fn<Promise<unknown>, unknown[]>();
jest.mock(
  '../../DeviceNetworkService',
  () => ({
    deviceNetworkService: { start: () => Promise.resolve(), listDevices: () => Promise.resolve(mockDevices), sendRpc: (...arguments_: unknown[]) => mockRpc(...arguments_) },
  }),
);
import { loadRemoteWorkspaceDirectory, loadRemoteWorkspaceImportData, WORKSPACE_DIRECTORY_METHOD, WORKSPACE_IMPORT_METHOD } from '../index';
beforeEach(() => mockRpc.mockReset());
it('reads a paired desktop directory without requesting credentials', async () => {
  const workspaces = [{ workspaceId: 'wiki', workspaceName: '我的笔记', syncType: 'git', available: true }, {
    workspaceId: 'html',
    workspaceName: 'HTML',
    syncType: 'html',
    available: false,
  }];
  mockRpc.mockResolvedValue({ version: 1, workspaces });
  expect(await loadRemoteWorkspaceDirectory('paired-desktop')).toEqual(workspaces);
  expect(mockRpc).toHaveBeenCalledWith('paired-desktop', WORKSPACE_DIRECTORY_METHOD, { version: 1 }, { signal: undefined });
});
it('fetches import credentials only for the selected workspace and preserves QR payload fields', async () => {
  const payload = {
    workspaceId: 'wiki',
    workspaceName: 'Wiki',
    baseUrl: 'http://192.168.1.2:5212',
    tokenAuthHeaderName: 'Authorization',
    tokenAuthHeaderValue: 'Bearer secret',
    subWorkspaces: [{ id: 'sub', name: 'Subwiki' }],
  };
  mockRpc.mockResolvedValue(payload);
  expect(await loadRemoteWorkspaceImportData('paired-desktop', 'wiki')).toEqual(payload);
  expect(mockRpc).toHaveBeenCalledWith('paired-desktop', WORKSPACE_IMPORT_METHOD, { version: 1, workspaceId: 'wiki' }, { signal: undefined });
});
it('blocks unknown peers before network RPC and rejects mismatched imports', async () => {
  await expect(loadRemoteWorkspaceDirectory('stranger')).rejects.toThrow('workspace_directory_untrusted');
  expect(mockRpc).not.toHaveBeenCalled();
  mockRpc.mockResolvedValue({ workspaceId: 'other', baseUrl: 'https://example.test' });
  await expect(loadRemoteWorkspaceImportData('paired-desktop', 'wiki')).rejects.toThrow('workspace_directory_invalid');
});
it('rejects invalid directory entries and forwards cancellation', async () => {
  const controller = new AbortController();
  mockRpc.mockResolvedValue({ version: 1, workspaces: [{ workspaceId: 'wiki' }] });
  await expect(loadRemoteWorkspaceDirectory('paired-desktop', controller.signal)).rejects.toThrow('workspace_directory_invalid');
  expect(mockRpc.mock.calls[0][3]).toEqual({ signal: controller.signal });
});
