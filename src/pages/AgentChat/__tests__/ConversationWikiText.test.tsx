import React from 'react';
import { useConversationWikiText, WikiTextProvider } from '../ConversationWikiText';

const mockExternal = jest.fn();
const mockMeta = jest.fn<Promise<unknown>, [string]>();
const mockOpen = jest.fn();
jest.mock('@memeloop/react-ui/native', () => ({ useWikiTextPreview: jest.fn() }));
jest.mock('@native-html/render', () => ({
  TRenderEngineProvider: 'Engine',
  RenderHTMLConfigProvider: 'Config',
  useRendererProps: () => ({ onPress: mockExternal }),
}));
jest.mock('react-native', () => ({ View: 'View', Text: 'Text' }));
jest.mock('react-native-paper', () => ({ useTheme: () => ({ colors: {} }) }));
jest.mock('../../../services/AgentStorageService', () => ({
  mobileAgentStorage: {
    observeConversationDirectory: () => () => {},
    getConversationMeta: (id: string) => mockMeta(id),
  },
}));
jest.mock('../localWikiRender', () => ({ subscribeLocalWikiReady: () => () => {} }));
jest.mock('../remoteWikiRequest', () => ({}));

type Press = (event: object, normalized: string, attributes: { href: string }, target: string) => void;
interface View {
  root: { findByType: (type: string) => { props: { renderersProps: { a: { onPress: Press } } } } };
  update: (element: React.ReactElement) => void;
  unmount: () => void;
}
const { create, act: reactAct } = jest.requireActual<{
  create: (element: React.ReactElement) => View;
  act: (callback: () => Promise<void>) => Promise<void>;
}>(require.resolve('react-test-renderer', { paths: [require.resolve('jest-expo/package.json')] }));

function act(callback: () => void) {
  return reactAct(() => {
    callback();
    return Promise.resolve();
  });
}

function Chat({ id }: { id: string }) {
  const { renderWiki } = useConversationWikiText(id, 'phone', 'execution-node', 0);
  return <WikiTextProvider renderWiki={renderWiki} onOpen={mockOpen}>{null}</WikiTextProvider>;
}

let view: View;
const press = () => view.root.findByType('Config').props.renderersProps.a.onPress;
const tap = (href: string, handler = press()) => {
  handler({}, `https://normalized.invalid/${href}`, { href }, '_self');
};
beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  jest.clearAllMocks();
});
afterEach(async () => {
  await act(() => {
    view.unmount();
  });
});

it('decodes the original fragment once and opens the rendering Wiki, not the execution node or browser', async () => {
  mockMeta.mockResolvedValueOnce({ wiki: { nodeId: 'desktop', workspaceId: 'mwc' } });
  await act(() => {
    view = create(<Chat id='synced' />);
  });
  tap('#MWC%2F%E7%AC%94%E8%AE%B0%20%252F%23A+B');
  tap('#');
  tap('#bad%2');
  expect(mockOpen.mock.calls).toEqual([[{
    peerId: 'desktop',
    workspaceId: 'mwc',
    navigation: { title: 'MWC/笔记 %2F#A+B' },
  }]]);
  expect(mockExternal).not.toHaveBeenCalled();
  press()({}, 'https://example.org/#MWC', { href: 'https://example.org/#MWC' }, '_blank');
  expect(mockExternal).toHaveBeenCalledTimes(1);
});

it('uses the execution default for legacy chats and drops stale taps and late bindings across switches', async () => {
  const late = Promise.withResolvers<unknown>();
  mockMeta.mockResolvedValueOnce({}).mockReturnValueOnce(late.promise).mockResolvedValueOnce({ wiki: { nodeId: 'phone', workspaceId: 'local' } });
  await act(() => {
    view = create(<Chat id='legacy' />);
  });
  const old = press();
  tap('#MWC%2F1');
  await act(() => {
    view.update(<Chat id='slow' />);
  });
  tap('#wrong');
  tap('#wrong', old);
  await act(() => {
    view.update(<Chat id='current' />);
  });
  await act(() => {
    late.resolve({ wiki: { nodeId: 'wrong', workspaceId: 'wrong' } });
  });
  tap('#MWC%2F2');
  expect(mockOpen.mock.calls).toEqual([
    [{ peerId: 'execution-node', workspaceId: 'default', navigation: { title: 'MWC/1' } }],
    [{ peerId: 'phone', workspaceId: 'local', navigation: { title: 'MWC/2' } }],
  ]);
  expect(mockExternal).not.toHaveBeenCalled();
});
