import { runInNewContext } from 'node:vm';
import React from 'react';
import { webViewCallbackKey } from 'react-native-postmessage-cat/utils';
import webviewPreloadedJS from 'react-native-postmessage-cat/webview-string';
import type { WikiState } from '../../../store/workspace';
import { LocalWikiView } from '../../AgentChat/LocalWikiView';
import { localWikiRender, subscribeLocalWikiReady } from '../../AgentChat/localWikiRender';
import { LocalWikiBridge } from '../localWikiBridge';

const mockState: WikiState = { workspaces: [], defaultWorkspaceId: null, customWikiFolderPath: null };
const mockSubscribers = new Set<() => void>();
const mockSend = jest.fn();
jest.mock('react-native-postmessage-cat/utils', () => ({ webViewCallbackKey: '__reactNativePostMessageCatCallback__' }));
jest.mock('react-native-postmessage-cat', () => ({
  ProxyPropertyType: { Function: 'function' },
  registrations: { 'wiki-hook-service': { sendDataToWebView: (...parameters: unknown[]) => { mockSend(...parameters); } } },
}));
jest.mock('../../../store/workspace', () => ({
  useWorkspaceStore: Object.assign((selector: (state: WikiState) => unknown) => selector(mockState), {
    getState: () => mockState,
    subscribe: (listener: () => void) => {
      mockSubscribers.add(listener);
      return () => mockSubscribers.delete(listener);
    },
  }),
}));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('react-native', () => ({ View: 'View', StyleSheet: { create: (styles: unknown) => styles } }));
jest.mock('react-native-paper', () => ({ Portal: 'Portal', Snackbar: 'Snackbar', Text: 'Text' }));
jest.mock('expo-crypto', () => ({ randomUUID: () => jest.requireActual<typeof import('node:crypto')>('node:crypto').randomUUID() }));
jest.mock('../useStreamChunksToWebView/webviewSideReceiver', () => ({ getWebviewSideReceiver: () => 'script' }));
jest.mock('../HtmlWikiViewer', () => ({ HtmlWikiViewer: 'HtmlWikiViewer' }));
jest.mock('../WikiViewer', () => ({ WikiViewer: 'WikiViewer' }));

interface View {
  update(element: React.ReactElement): void;
  unmount(): void;
  root: { findAllByType(type: string): Array<{ props: Record<string, unknown> }> };
}
const { create, act } = jest.requireActual<{
  create: (element: React.ReactElement) => View;
  act: (callback: () => void) => Promise<void>;
}>(require.resolve('react-test-renderer', { paths: [require.resolve('jest-expo/package.json')] }));

const cleanups: Array<() => void> = [];
let view: View | undefined;
beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  mockState.defaultWorkspaceId = null;
  mockState.workspaces = [
    { id: 'help', name: '?', type: 'webpage', uri: 'https://example.com' },
    { id: 'notes', name: 'Notes', type: 'wiki', syncedServers: [], wikiFolderLocation: '/notes' },
    { id: 'other', name: 'Other', type: 'wiki', syncedServers: [], wikiFolderLocation: '/other' },
  ];
});
afterEach(async () => {
  for (const close of cleanups.splice(0)) close();
  await act(() => { view?.unmount(); });
  view = undefined;
  jest.useRealTimers();
});

// Execute the very scripts injected by the app. Only the TW runtime and the
// WebView transport are stand-ins, so quoting and message routing are tested.
function mountWiki(id: string) {
  const messages: string[] = [];
  const renderText = jest.fn((_output: string, _input: string, text: string) => `<p>${id}:${text}</p>`);
  const context = {
    location: { origin: 'http://localhost:5212' },
    window: {
      meta: () => ({ workspaceID: id }),
      ReactNativeWebView: { postMessage: (data: string) => messages.push(data) },
      $tw: { rootWidget: {}, wiki: { renderText } },
    },
  };
  const bridge = new LocalWikiBridge(id, script => { runInNewContext(script, context); });
  const close = bridge.mount();
  cleanups.push(close);
  const boot = () => {
    runInNewContext(bridge.initScript(), context);
    bridge.onMessage(messages.shift()!);
  };
  return { bridge, boot, close, messages, renderText };
}

it('starts a hidden native viewer lazily, then shows and hides the same instance', async () => {
  await act(() => { view = create(<LocalWikiView workspaceId='default' visible={false} />); });
  expect(view!.root.findAllByType('WikiViewer')).toHaveLength(0);
  const ready = jest.fn();
  cleanups.push(subscribeLocalWikiReady('default', ready));
  const source = '[[one]]\n"\\`); throw new Error("not code"); //';
  let result!: Promise<string[]>;
  await act(() => { result = Promise.all([localWikiRender('default', source), localWikiRender('notes', 'two')]); });
  const instances = view!.root.findAllByType('WikiViewer');
  expect(instances).toHaveLength(1);
  expect(instances[0].props).toMatchObject({ embedded: true, wikiWorkspace: { id: 'notes' } });
  const wiki = mountWiki('notes');
  expect(wiki.renderText).not.toHaveBeenCalled();
  wiki.boot();
  expect(ready).toHaveBeenCalledTimes(1);
  expect(wiki.renderText).toHaveBeenCalledWith('text/html', 'text/vnd.tiddlywiki', source);
  for (const data of wiki.messages.reverse()) wiki.bridge.onMessage(data);
  await expect(result).resolves.toEqual([`<p>notes:${source}</p>`, '<p>notes:two</p>']);
  for (const visible of [true, false, true]) {
    await act(() => { view!.update(<LocalWikiView workspaceId='notes' visible={visible} />); });
    expect(view!.root.findAllByType('WikiViewer')[0]).toBe(instances[0]);
  }
});

it('navigates the existing embedded viewer via the native transport and ignores a different workspace', async () => {
  const page = (title?: string) => <LocalWikiView workspaceId='default' visible={!!title} navigation={title ? { title } : undefined} />;
  await act(() => { view = create(page('MWC/first')); });
  const viewer = view!.root.findAllByType('WikiViewer')[0];
  const navigate = jest.fn();
  let workspaceID = 'notes';
  const window = {
    meta: () => ({ workspaceID }),
    $tw: { rootWidget: {}, wiki: {}, Story: class { navigateTiddler = navigate; } },
  } as Record<string, unknown>;
  runInNewContext(webviewPreloadedJS, { window, EventTarget, CustomEvent });
  runInNewContext(String(viewer.props.webviewSideReceiver), { window, script: true });
  const transport = window[webViewCallbackKey] as { trigger: (id: string, channel: string, data: unknown) => void };
  mockSend.mockImplementation((id: string, channel: string, data: unknown) => {
    transport.trigger(id, channel, data);
  });
  mountWiki('notes').boot();
  await act(() => { view!.update(page('MWC/second')); });
  await act(() => { view!.update(page('MWC/second')); });
  workspaceID = 'other';
  await act(() => { view!.update(page('do not open')); });
  expect(navigate.mock.calls).toEqual([['MWC/first'], ['MWC/second'], ['MWC/second']]);
  expect(view!.root.findAllByType('WikiViewer')[0]).toBe(viewer);
  mockSend.mockReset();
});

it('waits for TW boot, keeps the HTML Wiki scoped to its file and sends no save command', async () => {
  jest.useFakeTimers();
  const htmlFileLocation = 'file:///library/test.html';
  mockState.workspaces.push({ type: 'html', id: 'html', htmlFileLocation, name: 'Test', remoteHtmlUrl: '', syncedServers: [] });
  const renderText = jest.fn(() => '<strong>Test</strong>');
  const context = {
    window: {
      ReactNativeWebView: { postMessage: (data: string) => { bridge.onMessage(data); } },
      $tw: { wiki: { renderText }, rootWidget: undefined as object | undefined },
    },
    location: { href: 'file:///library/other.html' },
    URL,
    setTimeout,
  };
  const bridge = new LocalWikiBridge('html', script => { runInNewContext(script, context); });
  cleanups.push(bridge.mount());
  const result = localWikiRender('html', "''Test''");
  runInNewContext(bridge.initScript(htmlFileLocation), context);
  expect(jest.getTimerCount()).toBe(1); // only the request timeout
  context.location.href = `${htmlFileLocation}#Home`;
  runInNewContext(bridge.initScript(htmlFileLocation), context);
  jest.advanceTimersByTime(500);
  expect(renderText).not.toHaveBeenCalled();
  context.window.$tw.rootWidget = {};
  jest.advanceTimersByTime(100);
  await expect(result).resolves.toBe('<strong>Test</strong>');
  expect(renderText).toHaveBeenCalledTimes(1);
  expect(jest.getTimerCount()).toBe(0);
});

it('follows default changes and unsubscribes from the previous Wiki', () => {
  const ready = jest.fn();
  const stop = subscribeLocalWikiReady('default', ready);
  mockState.defaultWorkspaceId = 'other';
  for (const notify of mockSubscribers) notify();
  expect(ready).toHaveBeenCalledTimes(1);
  mountWiki('notes').boot();
  expect(ready).toHaveBeenCalledTimes(1);
  mountWiki('other').boot();
  expect(ready).toHaveBeenCalledTimes(2);
  stop();
  expect(mockSubscribers.size).toBe(0);
});

it('never substitutes another Wiki or accepts a result from the wrong WebView', async () => {
  mockState.defaultWorkspaceId = 'other';
  const notes = mountWiki('notes');
  notes.boot();
  await expect(localWikiRender('default', 'private')).rejects.toThrow('WIKI_NOT_RUNNING');
  expect(notes.renderText).not.toHaveBeenCalled();
  const other = mountWiki('other');
  other.boot();
  const result = localWikiRender('default', 'private');
  expect(notes.bridge.onMessage('normal IPC')).toBe(false);
  notes.bridge.onMessage(other.messages[0]);
  mockState.defaultWorkspaceId = 'notes';
  other.bridge.onMessage(other.messages[0]);
  await expect(result).rejects.toThrow('WIKI_CHANGED');
});

it('cleans up on cancellation, timeout and viewer unmount', async () => {
  jest.useFakeTimers();
  const wiki = mountWiki('notes');
  const abort = new AbortController();
  const cancelled = localWikiRender('default', 'cancelled', abort.signal);
  abort.abort();
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
  const timed = localWikiRender('default', 'timeout');
  jest.advanceTimersByTime(120_000);
  await expect(timed).rejects.toThrow('WIKI_RENDER_TIMEOUT');
  wiki.boot();
  expect(wiki.renderText).not.toHaveBeenCalled();
  const closed = localWikiRender('default', 'closed');
  wiki.close();
  await expect(closed).rejects.toThrow('WIKI_CLOSED');
  expect(jest.getTimerCount()).toBe(0);
});

it('prompts for an existing Wiki instead of creating one or replacing a deleted default', async () => {
  mockState.defaultWorkspaceId = 'deleted';
  await act(() => { view = create(<LocalWikiView workspaceId='default' visible={false} />); });
  expect(view!.root.findAllByType('Snackbar')[0].props.children).toBe('AgentWiki.ChooseExisting');
  mockState.defaultWorkspaceId = null;
  mockState.workspaces.length = 1;
  await act(() => { view!.update(<LocalWikiView workspaceId='default' />); });
  expect(view!.root.findAllByType('Text')[0].props.children).toBe('AgentWiki.ChooseExisting');
  await expect(localWikiRender('default', 'test')).rejects.toThrow('WIKI_SELECTION_REQUIRED');
  expect(mockState.workspaces).toHaveLength(1);
});
