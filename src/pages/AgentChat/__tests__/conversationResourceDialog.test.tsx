import { Directory } from 'expo-file-system';
import React from 'react';
import { mobileAgentStorage } from '../../../services/AgentStorageService';
import { deviceNetworkService } from '../../../services/DeviceNetworkService';
import { ConversationResourceDialog } from '../ConversationResourceDialog';

jest.mock('expo-file-system', () => ({ Directory: { pickDirectoryAsync: jest.fn() } }));
jest.mock('react-native', () => ({ Modal: 'Modal', ScrollView: 'ScrollView', View: 'View', StyleSheet: { create: (styles: unknown) => styles } }));
jest.mock('react-native-paper', () => ({
  ActivityIndicator: 'Spinner',
  Appbar: { Header: 'Header', BackAction: 'Back', Content: 'Title' },
  Button: 'Button',
  Chip: 'Chip',
  Divider: 'Divider',
  List: { Item: 'Item', Icon: 'Icon' },
  Text: 'Text',
  useTheme: () => ({ colors: {} }),
}));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('../../../store/workspace', () => ({
  useWorkspaceStore: () => [{ id: 'notes', type: 'wiki', name: 'Notes' }],
}));
jest.mock('../../../services/AgentStorageService', () => ({
  mobileAgentStorage: { getConversationMeta: jest.fn(), appendLocalEvent: (event: { patch: object }) => mockAppend(event) },
}));
jest.mock('../../../services/DeviceNetworkService', () => ({
  deviceNetworkService: { pairedScriptDevices: jest.fn() },
}));
jest.mock('../../../services/SecureIdService', () => ({ createSecureDurableId: () => 'resource-list:123' }));

interface Renderer {
  root: { findAllByType(type: string): Array<{ props: { children?: string; title?: string; onPress: () => void } }> };
  unmount(): void;
}
const { create, act } = jest.requireActual<{
  create: (element: React.ReactElement) => Renderer;
  act: (callback: () => void) => PromiseLike<void>;
}>(require.resolve('react-test-renderer', { paths: [require.resolve('jest-expo/package.json')] }));
type DialogProps = React.ComponentProps<typeof ConversationResourceDialog>;
const onChanged = jest.fn();
const onOpen = jest.fn();
const send = jest.fn<Promise<unknown>, [AbortSignal]>();
const mockAppend = jest.fn<Promise<void>, [{ patch: object }]>();
let view: Renderer;

async function render(mode: DialogProps['mode'], executionPeerId = 'phone') {
  const devices: DialogProps['devices'] = [{
    peerId: 'peer',
    displayName: 'Laptop',
    platform: 'desktop',
    trusted: true,
    trustMode: 'local-pairing',
    reachability: { state: 'online', paths: ['lan'] },
    capabilities: { tools: [], mcpServers: [], imChannels: [], wikis: [], hasWiki: true, agentLoop: true },
  }];
  await act(() => {
    view = create(
      <ConversationResourceDialog
        conversationId='chat'
        localPeerId='phone'
        executionPeerId={executionPeerId}
        devices={devices}
        mode={mode}
        onChanged={onChanged}
        onDismiss={jest.fn()}
        onOpen={onOpen}
      />,
    );
  });
}

async function press(type: string, text: string) {
  const item = view.root.findAllByType(type).find(({ props }) => props.children === text || props.title === text);
  if (!item) throw new Error(`Missing ${type}: ${text}`);
  await act(() => {
    item.props.onPress();
  });
}

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  jest.resetAllMocks();
  (deviceNetworkService.pairedScriptDevices as jest.Mock).mockReturnValue({ on: (_peerId: string, signal: AbortSignal) => ({ call: () => send(signal) }) });
  const meta = { conversationId: 'chat' };
  (mobileAgentStorage.getConversationMeta as jest.Mock).mockImplementation(() => Promise.resolve({ ...meta }));
  mockAppend.mockImplementation(event => {
    Object.assign(meta, event.patch);
    return Promise.resolve();
  });
});

afterEach(async () => {
  await act(() => {
    view.unmount();
  });
});

it.each(['phone', 'peer'])('opens the execution default on %s without a binding or successful catalog', async executionPeerId => {
  send.mockRejectedValue(new Error('catalog unavailable'));
  await render('open', executionPeerId);
  await press('Item', 'AgentWiki.Default');
  expect(onOpen).toHaveBeenCalledWith({ peerId: executionPeerId, workspaceId: 'default', name: 'AgentWiki.Default' });
  expect(mockAppend).not.toHaveBeenCalled();
  expect(onChanged).not.toHaveBeenCalled();
});

it('aborts a pending peer catalog when switching to the phone and opens a registered local wiki', async () => {
  send.mockReturnValueOnce(new Promise(() => {}));
  await render('open', 'peer');
  const [signal] = send.mock.calls[0];
  await press('Chip', 'AgentResources.ThisPhone');
  expect(signal.aborted).toBe(true);
  await press('Item', 'Notes');
  expect(onOpen).toHaveBeenCalledWith({ peerId: 'phone', workspaceId: 'notes', name: 'Notes' });
});

it('attaches a system folder URI, sets and clears its default, then removes the attachment', async () => {
  (Directory.pickDirectoryAsync as jest.Mock).mockResolvedValue({ uri: 'content://tree/notes' });
  await render('folder');
  await press('Button', 'AgentResources.ChooseFolder');
  await press('Button', 'AgentResources.UseFolder');
  await press('Button', 'AgentResources.Attach');
  await press('Button', 'AgentResources.SetDefault');
  await press('Button', 'AgentResources.ClearDefault');
  await press('Button', 'AgentResources.Remove');
  const folder = { nodeId: 'phone', path: 'content://tree/notes' };
  expect(mockAppend.mock.calls.map(([event]) => event.patch)).toEqual([
    { resources: [{ ...folder, type: 'folder' }] },
    { folder },
    { folder: null },
    { resources: [] },
  ]);
  expect(onChanged).toHaveBeenCalledTimes(4);
  expect(send).not.toHaveBeenCalled();
});

it('does not notify when saving fails and lets the user retry the same Wiki', async () => {
  mockAppend.mockRejectedValueOnce(new Error('busy'));
  await render('wiki');
  await press('Item', 'Notes');
  await press('Button', 'AgentResources.SetDefault');
  expect(onChanged).not.toHaveBeenCalled();
  await press('Button', 'AgentResources.SetDefault');
  expect(onChanged).toHaveBeenCalledTimes(1);
  expect(mockAppend).toHaveBeenLastCalledWith(expect.objectContaining({
    patch: {
      wiki: { nodeId: 'phone', workspaceId: 'notes' },
      resources: [{ nodeId: 'phone', type: 'wiki', workspaceId: 'notes', name: 'Notes' }],
    },
  }));
});
