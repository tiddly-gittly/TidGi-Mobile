import React from 'react';
import { ConversationWikiLayout, type OpenWiki } from '../ConversationWikiLayout';

const mockSave = jest.fn();
const mockRemove = jest.fn();
let mockBack: (() => boolean) | undefined;
jest.mock('react-native', () => ({
  View: 'View',
  StyleSheet: { create: (styles: unknown) => styles },
  BackHandler: {
    addEventListener: (_: string, handler: () => boolean) => {
      mockBack = handler;
      return { remove: mockRemove };
    },
  },
  PanResponder: { create: (panHandlers: object) => ({ panHandlers }) },
}));
jest.mock('@react-navigation/native', () => ({
  useFocusEffect: (effect: () => void) => {
    jest.requireActual<typeof import('react')>('react').useEffect(effect, [effect]);
  },
}));
jest.mock('react-native-paper', () => ({ IconButton: 'Button', Text: 'Text', useTheme: () => ({ colors: {} }) }));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('../../../store/config', () => ({ useConfigStore: { getState: () => ({ set: mockSave }) } }));
jest.mock('../LocalWikiView', () => ({ LocalWikiView: 'Local' }));
jest.mock('../RemoteWikiView', () => ({ RemoteWikiView: 'Remote' }));

interface ElementView {
  props: {
    onLayout?: (event: { nativeEvent: { layout: { width: number } } }) => void;
    onPanResponderGrant?: () => void;
    onPanResponderMove?: (event: object, gesture: { dx: number }) => void;
    onPanResponderRelease?: (event: object, gesture: { dx: number }) => void;
    visible?: boolean;
    navigation?: { title: string };
  };
}
interface Renderer {
  root: { findAllByType(type: string): ElementView[] };
  update(next: React.ReactElement): void;
  unmount(): void;
}
const { create, act } = jest.requireActual<{
  create: (element: React.ReactElement) => Renderer;
  act: (callback: () => void) => PromiseLike<void>;
}>(require.resolve('react-test-renderer', { paths: [require.resolve('jest-expo/package.json')] }));

it('keeps the chat and Wiki alive during rotation and drag, and saves the ratio only on release', async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const close = jest.fn();
  const layout = (wiki?: OpenWiki) => (
    <ConversationWikiLayout localPeerId='phone' close={close} choose={jest.fn()} wiki={wiki} previewWikiId='default'>
      {React.createElement('Draft')}
    </ConversationWikiLayout>
  );
  let view!: Renderer;
  await act(() => {
    view = create(layout());
  });
  const first = (name: string) => view.root.findAllByType(name)[0];
  const draft = first('Draft');
  const local = first('Local');
  expect(local.props.visible).toBe(false);
  await act(() => {
    view.update(layout({ peerId: 'phone', workspaceId: 'default', navigation: { title: 'Local/Note' } }));
  });
  expect(first('Local')).toBe(local);
  expect(local.props.visible).toBe(true);
  expect(local.props.navigation?.title).toBe('Local/Note');
  await act(() => {
    view.update(layout({ peerId: 'server', workspaceId: 'default', navigation: { title: 'MWC/Note' } }));
  });
  const remote = first('Remote');
  expect(remote).toBeDefined();
  expect(remote.props.navigation?.title).toBe('MWC/Note');
  expect(local.props.navigation).toBeUndefined();
  const resize = (width: number) =>
    act(() => {
      first('View').props.onLayout!({ nativeEvent: { layout: { width } } });
    });
  const divider = () => view.root.findAllByType('View').find(item => item.props.onPanResponderGrant);
  await resize(370);
  expect(divider()).toBeUndefined();
  await resize(818);
  await act(() => {
    divider()!.props.onPanResponderGrant!();
    divider()!.props.onPanResponderMove!({}, { dx: -40 });
  });
  expect(mockSave).not.toHaveBeenCalled();
  await act(() => {
    divider()!.props.onPanResponderRelease!({}, { dx: -40 });
  });
  expect(mockSave).toHaveBeenCalledWith({ agentSplitRatio: 0.45 });
  await resize(370);
  expect(first('Remote')).toBe(remote);
  expect(first('Draft')).toBe(draft);
  expect(mockBack!()).toBe(true);
  expect(close).toHaveBeenCalledTimes(1);
  await act(() => {
    view.unmount();
  });
  expect(mockRemove).toHaveBeenCalled();
});
