import type { AgentDeviceRpcClient, PromptPreviewPrepareRequest } from 'memeloop/mobile';
import { PromptPreviewAuditSessionStore } from 'memeloop/mobile';
import React from 'react';
import { getActiveMobileAgentLoopService } from '../../../services/AgentLoopService';
import { ConversationSettings } from '../ConversationSettings';

jest.mock('expo-crypto', () => ({ randomUUID: () => jest.requireActual<typeof import('node:crypto')>('node:crypto').randomUUID() }));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh_CN' } }) }));
jest.mock('react-native', () => ({
  Modal: 'Modal',
  Platform: { OS: 'android' },
  View: 'View',
  Text: 'Text',
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  StyleSheet: { create: (styles: unknown) => styles },
}));
jest.mock('react-native-paper', () => ({
  Appbar: { Header: 'Header', BackAction: 'Back', Content: 'Title' },
  ActivityIndicator: 'Busy',
  Button: 'Button',
  Text: 'Text',
  useTheme: () => ({ colors: {} }),
}));
jest.mock('react-native-gifted-chat', () => ({}));
jest.mock('../../../services/AgentLoopService', () => ({ getActiveMobileAgentLoopService: jest.fn() }));
jest.mock('../../../services/AgentLoopService/modelRoutes', () => ({}));
jest.mock('../../../services/AgentStorageService', () => ({ mobileAgentStorage: {} }));

interface Renderer {
  root: { findByProps(props: { testID: string }): { props: { onPress(): void; children: string } } };
  unmount(): void;
}
const { create, act } = jest.requireActual<{
  create: (element: React.ReactElement) => Renderer;
  act: (callback: () => Promise<void>) => Promise<void>;
}>(require.resolve('react-test-renderer', { paths: [require.resolve('jest-expo/package.json')] }));

function snapshot(text: string) {
  return {
    request: {
      providerId: 'test',
      logicalModelId: 'model',
      wireModelId: 'model',
      apiMode: 'responses' as const,
      messages: [{ role: 'system' as const, content: 'common' }, { role: 'user' as const, content: text }],
    },
    provenance: [{ source: 'system' as const }, { source: 'conversation-message' as const }],
  };
}

let view: Renderer;
const control = (testID: string) => view.root.findByProps({ testID }).props;
const flush = (action: () => void) =>
  act(async () => {
    action();
    await Promise.resolve();
  });
const press = (testID: string) =>
  flush(() => {
    control(testID).onPress();
  });
const open = (getLoopService: jest.Mock, client?: AgentDeviceRpcClient) =>
  flush(() => {
    view = create(
      <ConversationSettings
        mode='prompt'
        localPeerId='phone'
        conversationId='conversation'
        getLoopService={getLoopService}
        client={client}
        draft='  draft  '
        onClose={jest.fn()}
      />,
    );
  });

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  jest.resetAllMocks();
  // Keep these JSON-only fixtures in the same Jest realm as the audit codec.
  jest.spyOn(globalThis, 'structuredClone').mockImplementation(<T,>(value: T) => JSON.parse(JSON.stringify(value)) as T);
});

afterEach(async () => {
  await flush(() => {
    view.unmount();
  });
  jest.restoreAllMocks();
});

it('uses the native inspector to compare a local capture on demand without restarting the runtime', async () => {
  const release = jest.spyOn(PromptPreviewAuditSessionStore.prototype, 'release');
  const detail = jest.spyOn(PromptPreviewAuditSessionStore.prototype, 'getDetail');
  const preparePromptPreview = jest.fn().mockResolvedValue({ definition: {}, prepared: snapshot('draft') });
  const getLoopService = jest.fn().mockResolvedValue({ preparePromptPreview });
  const getLatestModelRequest = jest.fn().mockReturnValueOnce(undefined).mockReturnValue(snapshot('sent'));
  (getActiveMobileAgentLoopService as jest.Mock).mockReturnValue({ getLatestModelRequest });
  await open(getLoopService);
  expect(getLatestModelRequest).not.toHaveBeenCalled();
  expect(detail).not.toHaveBeenCalled();
  await press('prompt-preview-compare');
  expect(control('prompt-preview-comparison').children).toContain('无法比较');
  expect(detail).not.toHaveBeenCalled();
  await press('prompt-preview-compare');
  expect(control('prompt-preview-comparison').children).toContain('首个变化：第 2 条消息');
  expect(control('prompt-preview-comparison').children).toContain('不代表服务商实际缓存命中');
  expect(getLatestModelRequest).toHaveBeenCalledWith('conversation');
  expect(getLoopService).toHaveBeenCalledTimes(1);
  expect(detail).toHaveBeenCalledTimes(2);
  expect(release).toHaveBeenCalledTimes(1);
  await press('prompt-preview-latest');
  await press('prompt-preview-compare');
  expect(preparePromptPreview).toHaveBeenLastCalledWith('conversation', '  draft  ', expect.any(AbortSignal));
  expect(control('prompt-preview-comparison').children).toContain('共同前缀：0 个工具定义，1 条消息');
  expect(release).toHaveBeenCalledTimes(3);
});

it('keeps both snapshots on the selected peer and releases a late comparison after cancel', async () => {
  let sequence = 0;
  const store = new PromptPreviewAuditSessionStore({ createSessionId: () => `remote-${++sequence}`, createRevision: () => 'v1' });
  const prepare = jest.fn(({ source }: PromptPreviewPrepareRequest) => Promise.resolve(store.createSession(snapshot(source ? 'remote sent' : 'remote preview'))));
  const detail = jest.fn(({ conversationId, ...request }: Parameters<AgentDeviceRpcClient['getPromptPreviewAuditDetail']>[0]) => {
    expect(conversationId).toBe('conversation');
    return Promise.resolve(store.getDetail(request));
  });
  const release = jest.fn(({ conversationId, ...request }: Parameters<AgentDeviceRpcClient['releasePromptPreviewAuditSession']>[0]) => {
    expect(conversationId).toBe('conversation');
    store.release(request);
    return Promise.resolve();
  });
  const cancel = jest.fn().mockResolvedValue(undefined);
  const client = {
    preparePromptPreviewExecutionModelRequest: prepare,
    getPromptPreviewAuditDetail: detail,
    releasePromptPreviewAuditSession: release,
    cancelPromptPreview: cancel,
  } as unknown as AgentDeviceRpcClient;
  const getLoopService = jest.fn();
  await open(getLoopService, client);
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(detail).not.toHaveBeenCalled();
  await press('prompt-preview-compare');
  expect(prepare.mock.calls[1][0]).toMatchObject({ conversationId: 'conversation', source: 'last-request' });
  expect(prepare.mock.calls[1][0]).not.toHaveProperty('inputText');
  expect(detail.mock.calls.map(([request]) => request.sessionId)).toEqual(['remote-2', 'remote-1']);
  expect(control('prompt-preview-comparison').children).toContain('首个变化：第 2 条消息');
  expect(release).toHaveBeenCalledWith({ conversationId: 'conversation', sessionId: 'remote-2', expectedRevision: 'v1' });
  await press('prompt-preview-latest');
  let finish!: (audit: ReturnType<typeof store.createSession>) => void;
  prepare.mockImplementationOnce(() =>
    new Promise(resolve => {
      finish = resolve;
    })
  );
  await press('prompt-preview-compare');
  const { requestId } = prepare.mock.calls[3][0];
  expect(prepare.mock.calls[3][0]).toEqual({ conversationId: 'conversation', requestId, inputText: '  draft  ' });
  await press('prompt-preview-compare');
  expect(cancel).toHaveBeenCalledWith({ conversationId: 'conversation', requestId });
  await flush(() => {
    finish(store.createSession(snapshot('late')));
  });
  expect(release).toHaveBeenCalledWith({ conversationId: 'conversation', sessionId: 'remote-4', expectedRevision: 'v1' });
  expect(store.size).toBe(1);
  expect(detail).toHaveBeenCalledTimes(2);
  expect(getLoopService).not.toHaveBeenCalled();
  expect(getActiveMobileAgentLoopService).not.toHaveBeenCalled();
});
