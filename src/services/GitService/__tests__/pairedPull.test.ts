import { fetchWikiGitBundle } from '@memeloop/libp2p/browser';
import { ExternalStorage } from 'expo-tiddlywiki-filesystem-android-external-storage';
import type { ServerState } from '../../../store/server';
import type { IWikiWorkspace } from '../../../store/workspace';
import { deviceNetworkService } from '../../DeviceNetworkService';
import { wikiAccess } from '../../WikiStorageService/wikiAccess';
import { gitHasChanges } from '../index';
import { pairedWikiSource, pullPairedWiki } from '../pairedPull';

jest.mock('@memeloop/libp2p/browser', () => ({ fetchWikiGitBundle: jest.fn() }), { virtual: true });
jest.mock('expo-crypto', () => ({ randomUUID: () => '87654321-abcd-4000-8000-0123456789ab' }));
jest.mock('../../../store/server', () => ({ ServerProvider: { TidGiDesktop: 'TidGi-Desktop' } }));
jest.mock('../../DeviceNetworkService', () => ({ deviceNetworkService: { start: jest.fn() } }));
jest.mock('../index', () => ({
  gitHasChanges: jest.fn(),
  gitResolveReference: () => 'a'.repeat(40),
  getCurrentBranch: () => 'main',
}));
jest.mock('expo-tiddlywiki-filesystem-android-external-storage', () => ({
  toPlainPath: (path: string) => path,
  ExternalStorage: { appendFileBase64: jest.fn(), deleteFile: jest.fn(), gitFastForwardFromBundle: jest.fn() },
}));

const wiki: IWikiWorkspace = {
  id: 'phone',
  name: 'Notes',
  order: 1,
  wikiFolderLocation: '/test/wiki',
  syncedServers: [],
  remoteSource: { peerId: 'desktop', workspaceId: 'desktop-notes' },
};
const name = 'peer-87654321-abcd-4000-8000-0123456789ab.bundle';
const file = `/test/wiki/.git/${name}`;
const fetchBundle = jest.mocked(fetchWikiGitBundle);
const startNetwork = jest.spyOn(deviceNetworkService, 'start');
const applyBundle = jest.spyOn(ExternalStorage, 'gitFastForwardFromBundle');
const appendFile = jest.spyOn(ExternalStorage, 'appendFileBase64');
const deleteFile = jest.spyOn(ExternalStorage, 'deleteFile');
const pull = () => pullPairedWiki(wiki, {}, new AbortController().signal);

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(gitHasChanges).mockResolvedValue(false);
});

it('refuses before inspecting Git until the last viewer of this Wiki unmounts', async () => {
  const closeFirst = wikiAccess(wiki.id).mount();
  const closeSecond = wikiAccess(wiki.id).mount();
  const closeOther = wikiAccess('other').mount();
  closeFirst();
  closeFirst(); // A stale cleanup must not release the second viewer.
  try {
    await expect(pull()).resolves.toBe('wiki-open');
    expect(gitHasChanges).not.toHaveBeenCalled();
    expect(startNetwork).not.toHaveBeenCalled();
    expect(fetchBundle).not.toHaveBeenCalled();
  } finally {
    closeSecond();
  }
  try {
    fetchBundle.mockResolvedValueOnce('downloaded');
    applyBundle.mockResolvedValueOnce(JSON.stringify({ ok: true, changed: true }));
    await expect(pull()).resolves.toBe('updated');
  } finally {
    closeOther();
  }
});

it('rechecks the viewer after download and cleans up without applying the bundle', async () => {
  let close: (() => void) | undefined;
  fetchBundle.mockImplementationOnce(async (_network, _peer, _request, append) => {
    await append(Uint8Array.of(1));
    close = wikiAccess(wiki.id).mount();
    return 'downloaded';
  });
  try {
    await expect(pull()).resolves.toBe('wiki-open');
    expect(applyBundle).not.toHaveBeenCalled();
    expect(deleteFile).toHaveBeenCalledWith(file);
  } finally {
    close?.();
  }
});

it.each(['open', 'abort'])('rechecks %s after waiting for earlier storage writes', async (action) => {
  const access = wikiAccess(wiki.id);
  const write = Promise.withResolvers<undefined>();
  const saving = access.runExclusive(() => write.promise);
  const spy = jest.spyOn(access, 'applyWhileClosed');
  const controller = new AbortController();
  fetchBundle.mockResolvedValueOnce('downloaded');
  const pulling = pullPairedWiki(wiki, {}, controller.signal);
  let close: (() => void) | undefined;
  try {
    // The download is all resolved promises, only the earlier write is blocked.
    await new Promise(resolve => setImmediate(resolve));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(applyBundle).not.toHaveBeenCalled();
    if (action === 'open') close = access.mount();
    else controller.abort();
    write.resolve(undefined);
    if (action === 'open') await expect(pulling).resolves.toBe('wiki-open');
    else await expect(pulling).rejects.toMatchObject({ name: 'AbortError' });
    expect(applyBundle).not.toHaveBeenCalled();
    expect(deleteFile).toHaveBeenCalledWith(file);
  } finally {
    spy.mockRestore();
    write.resolve(undefined);
    close?.();
    await saving;
  }
});

it('appends binary chunks to one temporary file and applies it against the original branch and head', async () => {
  fetchBundle.mockImplementation(async (_network, _peer, _request, append) => {
    await append(Uint8Array.of(0, 255));
    await append(Uint8Array.of(1));
    return 'downloaded';
  });
  applyBundle.mockResolvedValue(JSON.stringify({ ok: true, changed: true }));
  await expect(pull()).resolves.toBe('updated');
  expect(fetchBundle).toHaveBeenCalledWith(deviceNetworkService, 'desktop', { workspaceId: 'desktop-notes', have: 'a'.repeat(40) }, expect.any(Function), expect.any(AbortSignal));
  expect(appendFile.mock.calls).toEqual([[file, 'AP8=', true], [file, 'AQ==', false]]);
  expect(applyBundle).toHaveBeenCalledWith('/test/wiki', name, 'a'.repeat(40), 'main', null);
  expect(deleteFile).toHaveBeenCalledWith(file);
});

it('ties the Git tracking boundary to the single configured TidGi server and matching workspace', () => {
  const server = { id: 's', name: 'Desktop', uri: 'https://wiki.test/', provider: 'TidGi-Desktop', status: 'online' } as ServerState['servers'][string];
  const binding = { serverID: 's', syncActive: true, lastSync: 0 };
  const bound = { ...wiki, id: 'desktop-notes', syncedServers: [binding] };
  expect(pairedWikiSource(bound, { s: server })?.expectedOriginUrl).toBe('https://wiki.test/tw-mobile-sync/git/desktop-notes');
  expect(pairedWikiSource({ ...bound, id: 'another' }, { s: server })).toBeUndefined();
  expect(pairedWikiSource(bound, {})).toBeUndefined();
  expect(pairedWikiSource({ ...bound, syncedServers: [binding, { ...binding, serverID: 'other' }] }, { s: server })).toBeUndefined();
  expect(pairedWikiSource(bound, { s: { ...server, useStandardGitProtocol: true } })).toBeUndefined();
});

it('drops an interrupted transfer before passing it to JGit', async () => {
  fetchBundle.mockImplementation(async (_network, _peer, _request, append) => {
    await append(Uint8Array.of(0));
    throw new Error('stream_reset');
  });
  await expect(pull()).rejects.toThrow('stream_reset');
  expect(applyBundle).not.toHaveBeenCalled();
  expect(deleteFile).toHaveBeenCalledWith(file);
});

it('preserves uncommitted edits, independent commits and edits made while downloading', async () => {
  jest.mocked(gitHasChanges).mockResolvedValueOnce(true);
  await expect(pull()).resolves.toBe('needs-merge');
  expect(fetchBundle).not.toHaveBeenCalled();
  fetchBundle.mockResolvedValueOnce('diverged').mockResolvedValueOnce('unchanged');
  await expect(pull()).resolves.toBe('needs-merge');
  await expect(pull()).resolves.toBe('unchanged');
  expect(applyBundle).not.toHaveBeenCalled();
  fetchBundle.mockResolvedValueOnce('downloaded');
  applyBundle.mockResolvedValueOnce(JSON.stringify({ ok: false, error: 'worktree_not_clean' }));
  await expect(pull()).resolves.toBe('needs-merge');
});
