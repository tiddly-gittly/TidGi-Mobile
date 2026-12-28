import type { AgentDeviceRpcClient, PersonaContributions, PromptNode } from 'memeloop/mobile';
import { AGENT_DEVICE_RPC_METHODS, createAgentDeviceRpcClient, PromptPreviewAuditSessionStore } from 'memeloop/mobile';
import React from 'react';
import { getActiveMobileAgentLoopService, type MobileAgentLoopService } from '../../../services/AgentLoopService';
import { mobileAgentStorage } from '../../../services/AgentStorageService';
import { ConversationSettings } from '../ConversationSettings';

jest.mock('expo-crypto', () => ({ randomUUID: () => jest.requireActual<typeof import('node:crypto')>('node:crypto').randomUUID() }));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('react-native', () => ({ Modal: 'Modal', View: 'View', ScrollView: 'ScrollView', StyleSheet: { create: (styles: unknown) => styles } }));
jest.mock('react-native-paper', () => ({
  Appbar: { Header: 'Header', BackAction: 'Back', Content: 'Title' },
  ActivityIndicator: 'Busy',
  Button: 'Button',
  Checkbox: { Item: 'Checkbox' },
  Text: 'Text',
  TextInput: 'TextInput',
  useTheme: () => ({ colors: {} }),
}));
jest.mock('@memeloop/react-ui/native', () => ({ NativePromptExecutionInspector: 'Inspector', NativePromptTreeEditor: 'PromptEditor' }));
jest.mock('../../../services/AgentLoopService', () => ({ getActiveMobileAgentLoopService: jest.fn() }));
jest.mock('../../../services/AgentLoopService/modelRoutes', () => ({}));
jest.mock('../../../services/AgentStorageService', () => ({ mobileAgentStorage: { getAgentDefinition: jest.fn(), getConversationMeta: jest.fn(), appendLocalEvent: jest.fn() } }));

interface Node {
  props: {
    onPress(): void;
    onFieldSelect?: (path: string[]) => void;
    onChangeText(text: string): void;
    onChange(contributions: PersonaContributions): void;
    contributions?: PersonaContributions;
    formFieldsToScrollTo?: string[];
    slot?: string;
    value?: string;
    label?: string;
    status?: string;
    children?: string;
    audit: ReturnType<PromptPreviewAuditSessionStore['createSession']>;
  };
}
interface Renderer {
  root: {
    findByProps(props: { testID: string }): Node;
    findAllByType(type: string): Node[];
  };
  unmount(): void;
}
const { create, act } = jest.requireActual<{
  create: (element: React.ReactElement) => Renderer;
  act: (callback: () => Promise<void>) => Promise<void>;
}>(require.resolve('react-test-renderer', { paths: [require.resolve('jest-expo/package.json')] }));

const prompts: PromptNode[] = [{ id: 'root', children: [{ id: 'nested', role: 'system', text: 'original' }] }];
function snapshot(text: string) {
  return {
    request: {
      providerId: 'test',
      logicalModelId: 'model',
      wireModelId: 'wire',
      apiMode: 'responses' as const,
      messages: [{ role: 'system' as const, content: text }],
    },
    provenance: [{ source: 'prompt' as const, promptPath: [{ id: 'root' }] }],
  };
}
const next = { definitionId: 'definition', definition: { contributions: { prompts } }, prepared: snapshot('next') };
let view: Renderer;
const control = (testID: string) => view.root.findByProps({ testID }).props;
const inspector = () => view.root.findAllByType('Inspector')[0]?.props;
const flush = (action: () => void) =>
  act(async () => {
    action();
    await Promise.resolve();
  });
const open = (getLoopService: () => Promise<MobileAgentLoopService>, client?: AgentDeviceRpcClient, draft?: string) =>
  flush(() => {
    view = create(
      <ConversationSettings
        mode='prompt'
        draft={draft}
        localPeerId='phone'
        conversationId='conversation'
        getLoopService={getLoopService}
        client={client}
        onClose={jest.fn()}
      />,
    );
  });
const press = (id: string) =>
  flush(() => {
    control(id).onPress();
  });
beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  jest.resetAllMocks();
  // Node's native clone returns foreign-realm prototypes in Jest. These fixtures
  // contain only JSON; keep them in the same realm as Core's request validator.
  jest.spyOn(globalThis, 'structuredClone').mockImplementation(<T,>(value: T) => JSON.parse(JSON.stringify(value)) as T);
});
afterEach(async () => {
  await flush(() => {
    view.unmount();
  });
  jest.restoreAllMocks();
});

it('combines host and MJS tools without a persona allowlist or a model request', async () => {
  const profile = {
    id: 'minimal',
    name: 'Minimal',
    description: 'No fixed tool lists',
    workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' },
  };
  (mobileAgentStorage.getConversationMeta as jest.Mock).mockResolvedValue({ title: 'New', definitionId: profile.id });
  (mobileAgentStorage.getAgentDefinition as jest.Mock).mockResolvedValue(profile);
  const getConversationToolGroups = jest.fn().mockResolvedValue([
    'localLookup',
    'conversation-set-avatar',
    'conversation-send',
    'conversation-read-messages',
    'conversation-set-avatar',
  ]);
  const getLoopService = jest.fn().mockResolvedValue({ getConversationToolGroups });
  await flush(() => {
    view = create(<ConversationSettings mode='conversation' localPeerId='phone' conversationId='conversation' getLoopService={getLoopService} onClose={jest.fn()} />);
  });
  const tools = view.root.findAllByType('Checkbox').map(box => box.props.label);
  expect(tools).toEqual(expect.arrayContaining(['localLookup', 'conversation-set-avatar', 'conversation-send', 'conversation-read-messages']));
  expect(tools).not.toContain('image-generate');
  expect(new Set(tools).size).toBe(tools.length);
  expect(getConversationToolGroups).toHaveBeenCalledWith('conversation');
});

it('never offers denied tools or option-only IDs as session choices, even after a synced reset', async () => {
  (mobileAgentStorage.getConversationMeta as jest.Mock).mockResolvedValue({
    title: 'Notes',
    definitionId: 'local',
    disabledTools: [],
    instanceDelta: { toolPolicy: { disabledTools: ['localBlocked'], options: { privateOnly: { limit: 4 } } } },
  });
  (mobileAgentStorage.getAgentDefinition as jest.Mock).mockResolvedValue({
    id: 'local',
    name: 'Local',
    description: '',
    toolPolicy: { allowedTools: ['selected', 'hostBlocked'], disabledTools: ['hostBlocked'] },
  });
  const getLoopService = jest.fn().mockResolvedValue({ getConversationToolGroups: jest.fn().mockResolvedValue(['hostBlocked', 'localBlocked', 'discovered']) });
  await flush(() => {
    view = create(<ConversationSettings mode='conversation' localPeerId='phone' conversationId='conversation' getLoopService={getLoopService} onClose={jest.fn()} />);
  });
  expect(view.root.findAllByType('Checkbox').map(box => box.props.label)).toEqual(['discovered', 'selected']);
});

it('edits the named main slot independently of an explicitly empty primary prompt tree', async () => {
  const main = [{ id: 'special', text: 'named' }];
  const savePromptTree = jest.fn().mockResolvedValue(undefined);
  const preparePromptPreview = jest.fn().mockResolvedValue({ ...next, definition: { contributions: { prompts: [], promptTrees: { main } } } });
  await open(() => Promise.resolve({ savePromptTree, preparePromptPreview } as unknown as MobileAgentLoopService));
  await press('prompt-tree-named-main');
  const editor = view.root.findAllByType('PromptEditor')[0].props;
  expect(editor.slot).toBe('main');
  expect(editor.contributions).toEqual({ prompts: [], promptTrees: { main } });
  await flush(() => {
    editor.onChange({ ...editor.contributions, promptTrees: { main: [] } });
  });
  await press('prompt-source-save');
  expect(savePromptTree).toHaveBeenCalledWith('conversation', 'definition', main, [], 'main');
  await press('prompt-tree-main');
  const primary = view.root.findAllByType('PromptEditor')[0].props;
  expect(primary.slot).toBeUndefined();
  expect(primary.contributions?.prompts).toEqual([]);
});

it('requests only the remote conversation tool groups and saves a standalone opt-out without disclosing local settings', async () => {
  const requests: Array<{ method: string; parameters: unknown }> = [];
  const client = createAgentDeviceRpcClient({
    peerId: 'desktop',
    createRequestId: () => 'rpc-id',
    sendRpc: (_peer, method, parameters) => {
      requests.push({ method, parameters });
      return Promise.resolve({ groups: ['desktopSearch', 'conversation-set-identity'] });
    },
  });
  (mobileAgentStorage.getConversationMeta as jest.Mock).mockResolvedValue({
    title: 'Notes',
    definitionId: 'custom',
    disabledTools: [],
    instanceDelta: { toolPolicy: { allowedTools: ['phoneOnly'], disabledTools: ['desktopSearch'] } },
  });
  const getLoopService = jest.fn();
  const appendLocalEvent = jest.spyOn(mobileAgentStorage, 'appendLocalEvent');
  await flush(() => {
    view = create(
      <ConversationSettings mode='conversation' localPeerId='phone' conversationId='conversation' client={client} getLoopService={getLoopService} onClose={jest.fn()} />,
    );
  });
  expect(requests).toEqual([{ method: AGENT_DEVICE_RPC_METHODS.getConversationToolGroups, parameters: { conversationId: 'conversation' } }]);
  expect(getLoopService).not.toHaveBeenCalled();
  const boxes = view.root.findAllByType('Checkbox');
  expect(boxes.map(box => box.props.label)).toEqual(['desktopSearch', 'conversation-set-identity']);
  expect(boxes[0].props.status).toBe('checked');
  await flush(() => {
    boxes[0].props.onPress();
  });
  await press('conversation-settings-save');
  expect(appendLocalEvent).toHaveBeenCalledWith(expect.objectContaining({ patch: { disabledTools: ['desktopSearch'] } }));
});

it('checks normalized remote exclusions against advertised tools and refuses to overwrite a concurrent change', async () => {
  const client = createAgentDeviceRpcClient({
    peerId: 'desktop',
    createRequestId: () => 'rpc-id',
    sendRpc: () => Promise.resolve({ groups: ['conversation-set-identity'] }),
  });
  const meta = { title: 'Notes', definitionId: 'custom', disabledTools: ['updateConversationIdentity', 'notAdvertised'] };
  (mobileAgentStorage.getConversationMeta as jest.Mock).mockResolvedValueOnce(meta).mockResolvedValueOnce({
    ...meta,
    disabledTools: [...meta.disabledTools, 'conversation-send'],
  });
  const appendLocalEvent = jest.spyOn(mobileAgentStorage, 'appendLocalEvent');
  const onClose = jest.fn();
  await flush(() => {
    view = create(<ConversationSettings mode='conversation' localPeerId='phone' conversationId='conversation' client={client} getLoopService={jest.fn()} onClose={onClose} />);
  });
  const boxes = view.root.findAllByType('Checkbox');
  expect(boxes.map(box => box.props.label)).toEqual(['conversation-set-identity']);
  expect(boxes[0].props.status).toBe('unchecked');
  await flush(() => {
    boxes[0].props.onPress();
  });
  await press('conversation-settings-save');
  expect(appendLocalEvent).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
});

it('shows legacy and split exclusions once, saves normalized choices and never copies host denials', async () => {
  const original = ['conversation_trash', 'conversation_send', 'conversation-send', 'custom'];
  const meta = { title: 'New', definitionId: 'custom', disabledTools: original };
  (mobileAgentStorage.getConversationMeta as jest.Mock).mockResolvedValueOnce(meta).mockResolvedValueOnce({
    ...meta,
    // A peer may already have normalized and reordered the same exclusions.
    disabledTools: ['custom', 'conversation-send', 'conversation-purge', 'conversation-trash'],
  });
  (mobileAgentStorage.getAgentDefinition as jest.Mock).mockResolvedValue({
    id: 'custom',
    name: 'Custom',
    description: '',
    toolPolicy: { disabledTools: ['updateConversationIdentity'] },
  });
  const groups = ['conversation-set-identity', 'conversation-send', 'conversation-trash', 'conversation-purge'];
  const getLoopService = jest.fn().mockResolvedValue({ getConversationToolGroups: jest.fn().mockResolvedValue(groups) });
  const appendLocalEvent = jest.spyOn(mobileAgentStorage, 'appendLocalEvent');
  await flush(() => {
    view = create(<ConversationSettings mode='conversation' localPeerId='phone' conversationId='conversation' getLoopService={getLoopService} onClose={jest.fn()} />);
  });
  const boxes = view.root.findAllByType('Checkbox');
  expect(boxes.map(box => box.props.label)).toEqual(['conversation-send', 'conversation-trash', 'conversation-purge', 'custom']);
  for (const box of boxes) expect(box.props.status).toBe('unchecked');
  expect(appendLocalEvent).not.toHaveBeenCalled();
  await flush(() => {
    boxes[1].props.onPress();
  });
  await press('conversation-settings-save');
  expect(appendLocalEvent).toHaveBeenCalledWith(expect.objectContaining({
    patch: { disabledTools: ['conversation-purge', 'conversation-send', 'custom'] },
  }));
  expect(original).toEqual(['conversation_trash', 'conversation_send', 'conversation-send', 'custom']);
});

it('renames manually and clears a session opt-out without losing tool options or more recent model edits', async () => {
  const meta = {
    title: 'New',
    definitionId: 'memeloop:general-assistant',
    disabledTools: ['conversation-send'],
    instanceDelta: { toolPolicy: { options: { 'conversation-send': { scope: 'local' }, privateOnly: { scope: 'hidden' } } } },
  };
  const modelConfig = { providerId: 'shared', modelId: 'new' };
  const appendLocalEvent = jest.spyOn(mobileAgentStorage, 'appendLocalEvent');
  (mobileAgentStorage.getConversationMeta as jest.Mock).mockResolvedValueOnce(meta).mockResolvedValueOnce({
    ...meta,
    instanceDelta: { ...meta.instanceDelta, modelConfig },
  });
  const getLoopService = jest.fn().mockRejectedValue(new Error('offline'));
  const onClose = jest.fn();
  await flush(() => {
    view = create(<ConversationSettings mode='conversation' localPeerId='phone' conversationId='conversation' getLoopService={getLoopService} onClose={onClose} />);
  });
  const boxes = view.root.findAllByType('Checkbox');
  expect(boxes.map(box => box.props.label)).toEqual(['conversation-send']);
  const send = boxes.find(box => box.props.label === 'conversation-send')!;
  expect(send.props.status).toBe('unchecked');
  await flush(() => {
    send.props.onPress();
  });
  await flush(() => {
    control('conversation-title').onChangeText('Notes');
  });
  expect(appendLocalEvent).not.toHaveBeenCalled();
  await press('conversation-settings-save');
  expect(appendLocalEvent).toHaveBeenCalledWith(expect.objectContaining({
    conversationId: 'conversation',
    originNodeId: 'phone',
    patch: { title: 'Notes', disabledTools: [] },
  }));
  expect(onClose).toHaveBeenCalled();
  expect(getLoopService).toHaveBeenCalledTimes(1);
});

it('opens valid audit sessions, releases them on switching and never reconfigures the runtime for history', async () => {
  const release = jest.spyOn(PromptPreviewAuditSessionStore.prototype, 'release');
  const getLatestModelRequest = jest.fn(() => snapshot('sent'));
  const preparePromptPreview = jest.fn().mockResolvedValue(next);
  const service = { preparePromptPreview, getLatestModelRequest } as unknown as MobileAgentLoopService;
  jest.mocked(getActiveMobileAgentLoopService).mockReturnValue(service);
  const getService = jest.fn().mockResolvedValue(service);
  await open(getService, undefined, '  pending draft  ');
  expect(preparePromptPreview).toHaveBeenCalledWith('conversation', '  pending draft  ', expect.any(AbortSignal));
  const first = inspector().audit;
  expect(first.initialPage.items[0].preview).toBe('next');
  expect(view.root.findAllByType('Text').map(node => node.props.children)).toContain('AgentChat.Preview.NextDescription');
  expect(first.sessionId).not.toContain(':');
  expect(first.revision).not.toContain(':');
  await press('prompt-preview-latest');
  expect(release).toHaveBeenCalledWith({ sessionId: first.sessionId, expectedRevision: first.revision });
  expect(getLatestModelRequest).toHaveBeenCalledWith('conversation');
  expect(getService).toHaveBeenCalledTimes(1);
  expect(inspector().audit.initialPage.items[0].preview).toBe('sent');
  expect(view.root.findAllByType('Text').map(node => node.props.children)).not.toContain('AgentChat.Preview.NextDescription');
  expect(inspector().onFieldSelect).toBeUndefined();
  await press('prompt-preview-next');
  expect(inspector().audit.sessionId).not.toBe(first.sessionId);
  expect(release).toHaveBeenCalledTimes(2);
});

it('keeps the empty-history notice when an older preview finishes late', async () => {
  let finish!: (result: typeof next) => void;
  const pending = new Promise<typeof next>(resolve => {
    finish = resolve;
  });
  await open(() => Promise.resolve({ preparePromptPreview: () => pending } as unknown as MobileAgentLoopService));
  await press('prompt-preview-latest');
  await flush(() => {
    finish(next);
  });
  expect(control('prompt-preview-no-latest').children).toBe('AgentChat.Preview.NoLatest');
  expect(inspector()).toBeUndefined();
});

it.each([undefined, 'review'])('reveals the exact nested source in the local tree (%s) and refreshes it after saving', async slot => {
  const savePromptTree = jest.fn().mockResolvedValue(undefined);
  const review = [{ id: 'root', children: [{ id: 'nested', text: 'review only' }] }];
  const preparePromptPreview = jest.fn().mockResolvedValue({ ...next, definition: { contributions: { prompts, promptTrees: { review } } } });
  await open(() => Promise.resolve({ savePromptTree, preparePromptPreview } as unknown as MobileAgentLoopService));
  const path = [...(slot ? ['promptTrees', slot] : ['prompts']), 'root', 'nested'];
  await flush(() => {
    inspector().onFieldSelect!(path);
  });
  const editor = view.root.findAllByType('PromptEditor')[0].props;
  expect(editor.contributions).toEqual({ prompts, promptTrees: { review } });
  expect(editor.slot).toBe(slot);
  expect(editor.formFieldsToScrollTo).toEqual(path);
  const updated = [{ id: 'root', children: [{ id: 'nested', text: 'modified' }, { id: 'another', enabled: false }] }];
  await flush(() => {
    editor.onChange({ ...editor.contributions, ...(slot ? { promptTrees: { [slot]: updated } } : { prompts: updated }) });
  });
  await press('prompt-source-save');
  expect(savePromptTree).toHaveBeenCalledWith('conversation', 'definition', slot ? review : prompts, updated, slot);
  expect(preparePromptPreview).toHaveBeenCalledTimes(2);
  expect(inspector()).toBeDefined();
});

it('asks the selected peer for history and detail, never the local runtime or editor', async () => {
  let sequence = 0;
  const store = new PromptPreviewAuditSessionStore({ createSessionId: () => `remote-${++sequence}`, createRevision: () => 'v1' });
  const prepare = jest.fn(({ source }: { source?: string }) => Promise.resolve(store.createSession(snapshot(source === 'last-request' ? 'remote sent' : 'remote next'))));
  const release = jest.fn().mockResolvedValue(undefined);
  const client = {
    preparePromptPreviewExecutionModelRequest: prepare,
    releasePromptPreviewAuditSession: release,
    cancelPromptPreview: jest.fn().mockResolvedValue(undefined),
  } as unknown as AgentDeviceRpcClient;
  const getService = jest.fn();
  await open(getService, client, 'unsent');
  expect(prepare.mock.calls[0][0]).toHaveProperty('inputText', 'unsent');
  expect(inspector().audit.initialPage.items[0].preview).toBe('remote next');
  expect(prepare.mock.calls[0][0]).not.toHaveProperty('source');
  await press('prompt-preview-latest');
  expect(prepare.mock.calls[1][0]).toMatchObject({ conversationId: 'conversation', source: 'last-request' });
  expect(prepare.mock.calls[1][0]).toHaveProperty('requestId', expect.any(String));
  expect(prepare.mock.calls[1][0]).not.toHaveProperty('inputText');
  expect(release).toHaveBeenCalledWith({ conversationId: 'conversation', sessionId: 'remote-1', expectedRevision: 'v1' });
  expect(inspector().audit.initialPage.items[0].preview).toBe('remote sent');
  expect(inspector().onFieldSelect).toBeUndefined();
  await press('prompt-preview-next');
  prepare.mockRejectedValueOnce(new Error('prompt_preview_last_request_unavailable'));
  await press('prompt-preview-latest');
  expect(control('prompt-preview-no-latest').children).toBe('AgentChat.Preview.NoRemoteLatest');
  expect(getService).not.toHaveBeenCalled();
  expect(getActiveMobileAgentLoopService).not.toHaveBeenCalled();
});
