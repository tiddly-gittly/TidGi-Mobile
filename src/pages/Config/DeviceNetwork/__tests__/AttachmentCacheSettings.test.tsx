import React from 'react';
import { mobileAgentStorage } from '../../../../services/AgentStorageService';
import { attachmentCacheBytes } from '../../../../services/AgentStorageService/attachmentCachePolicy';
import { useConfigStore } from '../../../../store/config';
import { AttachmentCacheSettings } from '../AttachmentCacheSettings';

jest.mock('react-native', () => ({ View: 'View', StyleSheet: { create: (value: unknown) => value } }));
jest.mock('react-native-paper', () => ({
  Button: 'Button',
  Dialog: Object.assign(({ visible, children }: { visible: boolean; children: React.ReactNode }) => visible ? children : null, {
    Title: 'Dialog.Title',
    Content: 'Dialog.Content',
    Actions: 'Dialog.Actions',
  }),
  List: { Item: ({ right }: { right: () => React.ReactElement }) => right() },
  Portal: 'Portal',
  Switch: 'Switch',
  Text: 'Text',
  TextInput: 'TextInput',
}));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('../../../../utils/expoFileSystemStorage', () => ({
  expoFileSystemStorage: { getItem: () => null, setItem: jest.fn() },
}));
jest.mock('../../../../services/AgentStorageService', () => ({ mobileAgentStorage: { attachmentCache: { resize: jest.fn() } } }));

interface TestNode {
  props: {
    onPress: () => void | Promise<void>;
    onDismiss(): void;
    visible: boolean;
    accessibilityLabel: string;
    onChangeText(value: string): void;
    onValueChange(value: boolean): void;
    disabled: boolean;
    value: string | boolean;
  };
  findByProps(props: Record<string, unknown>): TestNode;
  findByType(type: string): TestNode;
}
interface TestView {
  root: TestNode;
  unmount(): void;
}
const { create, act } = jest.requireActual<{ create: (element: React.ReactElement) => TestView; act: (work: () => void | Promise<void>) => Promise<void> }>(
  require.resolve('react-test-renderer', { paths: [require.resolve('jest-expo/package.json')] }),
);

it('starts off at 1 GiB, persists valid limits only after resize and clears without changing preferences', async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let view!: TestView;
  await act(() => {
    view = create(<AttachmentCacheSettings />);
  });
  const input = () => view.root.findByType('TextInput').props;
  const save = () => view.root.findByProps({ children: 'Common.Save' }).props;
  const resize = jest.spyOn(mobileAgentStorage.attachmentCache, 'resize');
  expect(view.root.findByType('Switch').props.value).toBe(false);
  expect(input().value).toBe('1024');
  expect(attachmentCacheBytes(useConfigStore.getState().attachmentCacheLimitMiB)).toBe(1024 ** 3);
  await act(() => {
    view.root.findByType('Switch').props.onValueChange(true);
  });
  for (const value of ['0', '3.5', '-1', '99999999999999999']) {
    await act(() => {
      input().onChangeText(value);
    });
    expect(save().disabled).toBe(true);
  }
  expect(resize).not.toHaveBeenCalled();
  await act(() => {
    input().onChangeText('64');
  });
  resize.mockRejectedValueOnce(new Error('disk'));
  await act(() => save().onPress());
  expect(useConfigStore.getState().attachmentCacheLimitMiB).toBe(1024);
  await act(() => save().onPress());
  expect(resize).toHaveBeenLastCalledWith(64 * 1024 ** 2);
  resize.mockClear();
  const byId = (id: string) => view.root.findByProps({ testID: `attachment-cache-clear${id}` }).props;
  const open = () => act(() => byId('').onPress());
  expect(byId('').accessibilityLabel).toBe('AttachmentCache.Clear');
  expect(byId('-dialog').visible).toBe(false);
  await open();
  expect(byId('-dialog').visible).toBe(true);
  expect(view.root.findByProps({ children: 'AttachmentCache.ClearDescription' })).toBeDefined();
  expect(byId('-cancel').accessibilityLabel).toBe('Common.Cancel');
  expect(byId('-confirm').accessibilityLabel).toBe('AttachmentCache.ConfirmClear');
  expect(resize).not.toHaveBeenCalled();
  const staleConfirm = byId('-confirm').onPress;
  await act(() => byId('-cancel').onPress());
  expect(byId('-dialog').visible).toBe(false);
  await act(staleConfirm);
  await open();
  await act(() => {
    byId('-dialog').onDismiss();
  });
  expect(byId('-dialog').visible).toBe(false);
  expect(resize).not.toHaveBeenCalled();
  await open();
  const confirm = byId('-confirm').onPress;
  await act(async () => {
    await Promise.all([confirm(), confirm()]);
  });
  expect(byId('-dialog').visible).toBe(false);
  expect(resize).toHaveBeenCalledTimes(1);
  expect(resize).toHaveBeenCalledWith(0);
  expect(useConfigStore.getState()).toMatchObject({ autoDownloadAttachments: true, attachmentCacheLimitMiB: 64 });
  await act(() => {
    view.unmount();
  });
});
