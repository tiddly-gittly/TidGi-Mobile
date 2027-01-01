import { runInNewContext } from 'node:vm';
import React from 'react';
import { RemoteWikiView } from '../RemoteWikiView';
import type { WikiWebResponse } from '@memeloop/tiddlywiki/web';
import { remoteWikiRequest } from '../remoteWikiRequest';

jest.mock('../remoteWikiRequest', () => ({ remoteWikiRequest: jest.fn() }));
jest.mock('expo-crypto', () => ({ randomUUID: () => 'session' }));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('react-native', () => ({ View: 'View', StyleSheet: { create: (styles: unknown) => styles } }));
jest.mock('react-native-webview', () => ({ WebView: 'WebView' }));
jest.mock('react-native-paper', () => ({ Button: 'Button', ActivityIndicator: 'Spinner', Text: 'Text' }));

interface RenderedView {
  root: {
    findAllByType(type: string): Array<{
      props: {
        onPress(): void;
        onError(): void;
        onMessage(event: { nativeEvent: { url: string; data: string } }): void;
        onShouldStartLoadWithRequest(request: { url: string }): boolean;
        source: { html: string; baseUrl: string };
      };
    }>;
  };
  update(element: React.ReactElement): void;
  unmount(): void;
}
const { create, act: reactAct } = jest.requireActual<{
  create: (element: React.ReactElement, options: { createNodeMock(): unknown }) => RenderedView;
  act: (operation: () => Promise<void>) => Promise<void>;
}>(require.resolve('react-test-renderer', { paths: [require.resolve('jest-expo/package.json')] }));

function act(operation: () => void) {
  return reactAct(() => {
    operation();
    return Promise.resolve();
  });
}

const request = jest.mocked(remoteWikiRequest);
const page = { status: 200, headers: {}, body: '<html><head></head><body>Wiki</body></html>' };
const injectJavaScript = jest.fn();
let view: RenderedView;

async function mount() {
  await act(() => {
    view = create(<RemoteWikiView peerId='desktop' workspaceId='notes' />, { createNodeMock: () => ({ injectJavaScript }) });
  });
}

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  request.mockReset();
  injectJavaScript.mockClear();
});
afterEach(async () => {
  await act(() => {
    view.unmount();
  });
});

it('retries an unavailable page, waits for Wiki boot, and offers retry after a renderer failure', async () => {
  request.mockResolvedValueOnce({ ...page, status: 503 }).mockResolvedValueOnce(page);
  await mount();
  expect(view.root.findAllByType('WebView')).toHaveLength(0);
  await act(() => {
    view.root.findAllByType('Button')[0].props.onPress();
  });
  const web = view.root.findAllByType('WebView')[0].props;
  expect(web.source.html).toContain('<body>Wiki</body>');
  expect(web.onShouldStartLoadWithRequest({ url: `${web.source.baseUrl}#Home` })).toBe(true);
  expect(web.onShouldStartLoadWithRequest({ url: 'https://other.invalid/' })).toBe(false);
  expect(view.root.findAllByType('Spinner')).toHaveLength(1);
  await act(() => {
    web.onMessage({ nativeEvent: { url: new URL(web.source.baseUrl).origin, data: '{"booted":true}' } });
  });
  expect(view.root.findAllByType('Spinner')).toHaveLength(0);
  await act(() => {
    web.onError();
  });
  expect(view.root.findAllByType('Button')).toHaveLength(1);
});

it('navigates once TW is ready and repeats clicks without reopening the remote Wiki', async () => {
  request.mockResolvedValue(page);
  const navigateTiddler = jest.fn();
  const context = {
    window: { $tw: { rootWidget: {}, wiki: {}, Story: class { navigateTiddler = navigateTiddler; } } },
    clearTimeout,
    setTimeout,
  };
  injectJavaScript.mockImplementationOnce((script: string) => { runInNewContext(script, context); });
  await mount();
  const open = (title: string) => act(() => {
    view.update(<RemoteWikiView peerId='desktop' workspaceId='notes' navigation={{ title }} />);
  });
  await open('superseded');
  const title = 'MWC/记录 "一" \\ # %2F';
  await open(title);
  expect(injectJavaScript).not.toHaveBeenCalled();
  const web = view.root.findAllByType('WebView')[0];
  await act(() => {
    web.props.onMessage({ nativeEvent: { url: web.props.source.baseUrl, data: '{"booted":true}' } });
  });
  expect(navigateTiddler).toHaveBeenCalledWith(title);
  injectJavaScript.mockImplementationOnce((script: string) => { runInNewContext(script, context); });
  await open(title);
  expect(navigateTiddler.mock.calls).toEqual([[title], [title]]);
  expect(request).toHaveBeenCalledTimes(1);
  expect(view.root.findAllByType('WebView')[0]).toBe(web);
});

it('pins XHR to the selected address and aborts in-flight requests on workspace change', async () => {
  const late = Promise.withResolvers<WikiWebResponse>();
  request.mockResolvedValueOnce(page).mockResolvedValueOnce({ status: 204, headers: {}, body: '' }).mockReturnValueOnce(late.promise).mockResolvedValueOnce(page);
  await mount();
  const web = view.root.findAllByType('WebView')[0].props;
  const message = (id: number, url = web.source.baseUrl) => {
    web.onMessage({ nativeEvent: { url, data: JSON.stringify({ id, method: 'GET', path: '/status', workspaceId: 'wrong' }) } });
  };
  await act(() => {
    message(1, 'https://other.invalid/');
    message(1, `${new URL(web.source.baseUrl).origin}.other.invalid/`);
    message(2, new URL(web.source.baseUrl).origin);
  });
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[1].slice(0, 2)).toEqual(['desktop', { workspaceId: 'notes', method: 'GET', path: '/status' }]);
  expect(injectJavaScript).toHaveBeenCalledWith(expect.stringContaining('__tidgiWikiReply(2,'));
  await act(() => {
    message(3);
    view.update(<RemoteWikiView peerId='desktop' workspaceId='other' />);
  });
  expect(request.mock.calls[2][2]?.aborted).toBe(true);
  expect(request.mock.calls[3][1]).toEqual({ method: 'GET', path: '/', workspaceId: 'other' });
  await act(() => {
    late.resolve(page);
  });
  expect(injectJavaScript).toHaveBeenCalledTimes(1);
});
