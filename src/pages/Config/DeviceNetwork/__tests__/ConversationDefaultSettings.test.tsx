import React from 'react';
import { ConversationDefaultSettings } from '../ConversationDefaultSettings';

let mockDefault: string | undefined = 'saved';
const mockSet = jest.fn((value: { defaultConversationId?: string }) => {
  mockDefault = value.defaultConversationId;
});
const mockSelect = jest.fn((id: string, _enabled: boolean) => {
  mockDefault = id;
  return Promise.resolve();
});
const mockSnapshot = { items: [{ conversationId: 'other', title: 'Other chat' }], hasMoreNewer: false, hasMoreOlder: false, loadingOlder: false, loadingNewer: false, error: null };
jest.mock('react-native', () => ({ View: 'View', ScrollView: 'ScrollView', StyleSheet: { create: (value: unknown) => value } }));
jest.mock('react-native-paper', () => {
  const ReactModule = jest.requireActual<typeof React>('react');
  return ({
    Button: 'Button',
    Searchbar: 'Searchbar',
    Dialog: Object.assign(({ children }: { children?: React.ReactNode }) => ReactModule.createElement('Dialog', {}, children), {
      Title: 'Dialog.Title',
      Content: 'Dialog.Content',
      ScrollArea: 'Dialog.ScrollArea',
      Actions: 'Dialog.Actions',
    }),
    List: { Item: 'List.Item' },
    Portal: 'Portal',
    Text: 'Text',
    useTheme: () => ({ colors: { error: 'red' } }),
  });
});
const mockTranslate = (key: string) => key;
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: mockTranslate }) }));
jest.mock(
  '../../../../store/config',
  () => ({
    useConfigStore: Object.assign((selector: (state: { defaultConversationId?: string }) => unknown) => selector({ defaultConversationId: mockDefault }), {
      getState: () => ({ set: mockSet }),
    }),
  }),
);
jest.mock('../../../../services/AgentStorageService', () => ({
  mobileAgentStorage: {
    getConversationMeta: () => Promise.resolve({ title: 'Saved chat' }),
    searchMentionableConversations: (query: string) => Promise.resolve(query === 'Archived' ? [{ conversationId: 'older', title: 'Archived chat' }] : []),
  },
}));
jest.mock('../../../../services/ConversationEntryService', () => ({ mobileConversationBindings: { setDeviceDefault: (id: string, enabled: boolean) => mockSelect(id, enabled) } }));
jest.mock('../../../AgentChat/conversationDirectory', () => ({
  MobileConversationDirectoryController: class {
    subscribe = () => () => {};
    getSnapshot = () => mockSnapshot;
    start = () => Promise.resolve();
    dispose = () => {};
  },
}));
interface TestNode {
  props: { onPress(): void; onChangeText(value: string): void; children?: unknown };
  findByProps(props: Record<string, unknown>): TestNode;
  findByType(type: string): TestNode;
}
interface TestView {
  root: TestNode;
  update(element: React.ReactElement): void;
  unmount(): void;
}
const { create, act } = jest.requireActual<{ create: (element: React.ReactElement) => TestView; act: (work: () => Promise<void>) => Promise<void> }>(
  require.resolve('react-test-renderer', { paths: [require.resolve('jest-expo/package.json')] }),
);
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
async function flush(work: () => void) {
  await act(async () => {
    work();
    await Promise.resolve();
  });
}
it('shows the persisted device default, allows choosing a conversation and restores most-recent entry', async () => {
  let view!: TestView;
  await flush(() => {
    view = create(<ConversationDefaultSettings />);
  });
  expect(view.root.findByProps({ testID: 'conversation-default-current' }).props.children).toBe('Saved chat');
  await flush(() => {
    view.root.findByProps({ testID: 'conversation-default-choose' }).props.onPress();
  });
  jest.useFakeTimers();
  try {
    await flush(() => {
      view.root.findByType('Searchbar').props.onChangeText('Archived');
    });
    await flush(() => {
      jest.advanceTimersByTime(200);
    });
  } finally {
    jest.useRealTimers();
  }
  await flush(() => {
    view.root.findByType('List.Item').props.onPress();
  });
  expect(mockSelect).toHaveBeenCalledWith('older', true);
  expect(view.root.findByProps({ testID: 'conversation-default-clear' }).props.children).toBe('ConversationEntry.RestoreMostRecent');
  await flush(() => {
    view.root.findByProps({ testID: 'conversation-default-clear' }).props.onPress();
    view.update(<ConversationDefaultSettings />);
  });
  expect(mockSet).toHaveBeenCalledWith({ defaultConversationId: undefined });
  expect(view.root.findByProps({ testID: 'conversation-default-current' }).props.children).toBe('ConversationEntry.OpenMostRecent');
  await flush(() => {
    view.unmount();
  });
});
