import React from 'react';
import type { WebView } from 'react-native-webview';
import { readTidgiConfig } from '../../../services/WikiStorageService/tidgiConfigManager';
import { wikiAccess } from '../../../services/WikiStorageService/wikiAccess';
import { FileSystemTiddlersReadStream } from '../useStreamChunksToWebView/FileSystemTiddlersReadStream';
import { useTiddlyWiki } from '../useTiddlyWiki';

jest.mock('expo-asset', () => ({ Asset: { loadAsync: () => Promise.resolve([{ localUri: 'html' }, { localUri: 'plugin' }, { localUri: 'ui' }]) } }));
jest.mock('expo-file-system/legacy', () => ({ readAsStringAsync: () => Promise.resolve('') }));
jest.mock('expo-tiddlywiki-filesystem-android-external-storage', () => ({}));
jest.mock('../../../../assets/plugins/syncadaptor-ui.html', () => 1);
jest.mock('../../../../assets/plugins/syncadaptor.html', () => 2);
jest.mock('../../../../assets/tiddlywiki/tiddlywiki-empty.html', () => 3);
jest.mock('../../../constants/paths', () => ({}));
jest.mock('../../../store/workspace', () => ({ useWorkspaceStore: { getState: () => ({ workspaces: [] }) } }));
jest.mock('../../../services/WikiStorageService/tidgiConfigManager', () => ({ readTidgiConfig: jest.fn(() => Promise.resolve({})) }));
jest.mock('../useStreamChunksToWebView', () => ({ useStreamChunksToWebView: () => ({ injectHtmlAndTiddlersStore: jest.fn() }) }));
jest.mock('../useStreamChunksToWebView/FileSystemTiddlersReadStream', () => ({
  FileSystemTiddlersReadStream: jest.fn(() => ({ init: jest.fn(), destroy: jest.fn(), removeAllListeners: jest.fn() })),
}));

interface Renderer {
  update(element: React.ReactElement): void;
  unmount(): void;
}
const { create, act } = jest.requireActual<{
  create: (element: React.ReactElement) => Renderer;
  act: (callback: () => void) => Promise<void>;
}>(require.resolve('react-test-renderer', { paths: [require.resolve('jest-expo/package.json')] }));

function Viewer({ id }: { id: string }) {
  const workspace = { id, name: id, wikiFolderLocation: `/test/${id}`, syncedServers: [] };
  useTiddlyWiki(workspace, true, { current: {} as WebView }, 0, false, { current: undefined });
  return null;
}

it('waits for an in-flight checkout before opening files and releases exactly the mounted workspace', async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const access = wikiAccess('notes');
  const finish = Promise.withResolvers<boolean>();
  const checkout = access.applyWhileClosed(() => finish.promise, changed => changed);
  await Promise.resolve();
  let view: Renderer | undefined;
  try {
    await act(() => {
      view = create(<Viewer id='notes' />);
    });
    expect(access.isOpen).toBe(true);
    expect(readTidgiConfig).not.toHaveBeenCalled();
    expect(FileSystemTiddlersReadStream).not.toHaveBeenCalled();
    finish.resolve(true);
    await checkout;
    await new Promise(resolve => setImmediate(resolve));
    expect(FileSystemTiddlersReadStream).toHaveBeenCalledTimes(1);
    await act(() => {
      view?.update(<Viewer id='other' />);
    });
    expect(access.isOpen).toBe(false);
    expect(wikiAccess('other').isOpen).toBe(true);
  } finally {
    finish.resolve(true);
    await act(() => {
      view?.unmount();
    });
  }
  expect(wikiAccess('other').isOpen).toBe(false);
});
