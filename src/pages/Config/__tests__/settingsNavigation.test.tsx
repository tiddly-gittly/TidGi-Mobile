import React from 'react';
import { ConfigDetail } from '../ConfigDetail';
import type { ConfigDetailPage } from '../detailPages';
import { Config } from '../index';

const { CommonActions, StackRouter } = jest.requireActual<Pick<typeof import('@react-navigation/native'), 'CommonActions' | 'StackRouter'>>(
  require.resolve('@react-navigation/routers', {
    paths: [require.resolve('@react-navigation/core', { paths: [require.resolve('@react-navigation/native')] })],
  }),
);
const mockNavigate = jest.fn();
const mockSet = jest.fn();
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('react-native', () => {
  const React = jest.requireActual<typeof import('react')>('react');
  return {
    Platform: { OS: 'android' },
    StyleSheet: { create: (value: unknown) => value },
    View: 'View',
    ScrollView: 'ScrollView',
    Alert: { alert: jest.fn() },
    Linking: {},
    SectionList: (props: { ListHeaderComponent: React.ReactNode; sections: Array<{ data: unknown[] }>; renderItem(item: { item: unknown }): React.ReactNode }) =>
      React.createElement(
        'SectionList',
        props,
        props.ListHeaderComponent,
        ...props.sections.flatMap((section, sectionIndex) =>
          section.data.map((item, index) => React.createElement(React.Fragment, { key: `${sectionIndex}:${index}` }, props.renderItem({ item })))
        ),
      ),
  };
});
jest.mock('react-native-paper', () => {
  const React = jest.requireActual<typeof import('react')>('react');
  return {
    Button: 'Button',
    Text: 'Text',
    SegmentedButtons: 'SegmentedButtons',
    Switch: 'Switch',
    TextInput: Object.assign((props: object) => React.createElement('TextInput', props), { Icon: 'Icon' }),
    List: { Item: 'ListItem', Icon: 'ListIcon', Subheader: 'ListSubheader' },
    useTheme: () => ({ colors: { onSurfaceVariant: '#555', background: '#fff' } }),
  };
});
jest.mock('styled-components/native', () => {
  const React = jest.requireActual<typeof import('react')>('react');
  const styled = (Component: React.ComponentType) => () => (props: object) => React.createElement(Component, props);
  return { styled: Object.assign(styled, { SectionList: styled(jest.requireMock<{ SectionList: React.ComponentType }>('react-native').SectionList) }) };
});
jest.mock('beautiful-react-hooks/useDebouncedCallback', () => ({ __esModule: true, default: (callback: unknown) => callback }));
jest.mock('../../../components/PreferenceWidgets', () => ({ FlexibleText: 'Text', SwitchContainer: 'View' }));
jest.mock('../../../store/config', () => ({ useConfigStore: (selector: (state: object) => unknown) => selector({ set: mockSet }) }));
jest.mock('../schema/actionRegistry', () => ({ getActionHandler: () => undefined }));
jest.mock('../schema/customItems', () => ({ getCustomItem: () => undefined }));
jest.mock('../DeviceNetwork/DeviceNetworkSettings', () => ({
  DeviceNetworkSettings: () => {
    const React = jest.requireActual<typeof import('react')>('react');
    return React.createElement('DevicePage', { focus: jest.requireActual<typeof import('../focus')>('../focus').useConfigFocus() });
  },
}));
jest.mock('../AI/AIProviderSettings', () => ({
  AIProviderSettings: () => {
    const React = jest.requireActual<typeof import('react')>('react');
    return React.createElement('ProviderPage', { focus: jest.requireActual<typeof import('../focus')>('../focus').useConfigFocus() });
  },
}));
jest.mock('../AI/AIModelSettings', () => ({
  AIModelSettings: () => {
    const React = jest.requireActual<typeof import('react')>('react');
    return React.createElement('ModelPage', { focus: jest.requireActual<typeof import('../focus')>('../focus').useConfigFocus() });
  },
}));
jest.mock('../AI/WorkflowSettings', () => ({
  WorkflowSettings: () => {
    const React = jest.requireActual<typeof import('react')>('react');
    return React.createElement('WorkflowPage', { focus: jest.requireActual<typeof import('../focus')>('../focus').useConfigFocus() });
  },
}));

interface Node {
  props: { testID?: string; placeholder?: string; focus?: unknown; onPress(): void; onChangeText(value: string): void };
  findByType(type: string): Node;
  findAllByType(type: string): Node[];
  findByProps(props: Record<string, unknown>): Node;
}
interface View {
  root: Node;
  update(element: React.ReactElement): void;
  unmount(): void;
}
const { create, act } = jest.requireActual<{ create: (element: React.ReactElement) => View; act: (work: () => Promise<void>) => Promise<void> }>(
  require.resolve('react-test-renderer', { paths: [require.resolve('jest-expo/package.json')] }),
);
let view: View;
const render = async (element: React.ReactElement) => {
  await act(async () => {
    await Promise.resolve();
    view = create(element);
  });
};
const configProps = { route: { key: 'settings', name: 'Config' }, navigation: { navigate: mockNavigate } } as unknown as React.ComponentProps<typeof Config>;
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  jest.clearAllMocks();
});
afterEach(async () => {
  await act(async () => {
    await Promise.resolve();
    view.unmount();
  });
});

it('opens each dedicated page from actual preference rows without mutating settings', async () => {
  await render(<Config {...configProps} />);
  const entries = view.root.findAllByType('ListItem');
  expect(entries.map(entry => entry.props.testID)).toEqual(['config-open-device-network', 'config-open-external-api', 'config-open-models', 'config-open-workflows']);
  for (const entry of entries) {
    await act(async () => {
      await Promise.resolve();
      entry.props.onPress();
    });
  }
  expect(mockNavigate.mock.calls).toEqual([
    ['ConfigDetail', { page: 'device-network' }],
    ['ConfigDetail', { page: 'external-api' }],
    ['ConfigDetail', { page: 'models' }],
    ['ConfigDetail', { page: 'workflows' }],
  ]);
  expect(mockSet).not.toHaveBeenCalled();
  expect(view.root.findAllByType('DevicePage')).toHaveLength(0);
  expect(view.root.findAllByType('ProviderPage')).toHaveLength(0);
  expect(view.root.findAllByType('ModelPage')).toHaveLength(0);
});

it('keeps dedicated entries searchable by their description and restores all entries after clearing search', async () => {
  await render(<Config {...configProps} />);
  const search = view.root.findAllByType('TextInput').find(input => input.props.placeholder === 'Preference.SearchSettings')!;
  await act(async () => {
    await Promise.resolve();
    search.props.onChangeText('AIProvidersSummary');
  });
  expect(view.root.findAllByType('ListItem').map(entry => entry.props.testID)).toEqual(['config-open-external-api']);
  await act(async () => {
    await Promise.resolve();
    view.root.findByType('ListItem').props.onPress();
  });
  expect(mockNavigate).toHaveBeenCalledWith('ConfigDetail', { page: 'external-api' });
  await act(async () => {
    await Promise.resolve();
    search.props.onChangeText('');
  });
  expect(view.root.findAllByType('ListItem')).toHaveLength(4);
});

it.each([['device-network', 'DevicePage'], ['external-api', 'ProviderPage'], ['models', 'ModelPage'], ['workflows', 'WorkflowPage']] as const)(
  'mounts only the requested %s detail page and passes focused field context',
  async (page: ConfigDetailPage, component) => {
    const props = { route: { key: 'detail', name: 'ConfigDetail', params: { page, focusField: 'api-key', providerId: 'isolated-provider' } } } as unknown as React.ComponentProps<
      typeof ConfigDetail
    >;
    await render(<ConfigDetail {...props} />);
    expect(view.root.findByType('ScrollView').props.testID).toBe('config-detail-' + page);
    expect(view.root.findByType(component).props.focus).toEqual({ item: page, field: 'api-key', providerId: 'isolated-provider' });
    for (const other of ['DevicePage', 'ProviderPage', 'ModelPage'].filter(name => name !== component)) expect(view.root.findAllByType(other)).toHaveLength(0);
  },
);

it('clears detail focus when navigating from a targeted provider to another detail page', async () => {
  const props = (parameters: object) => ({ route: { key: 'detail', name: 'ConfigDetail', params: parameters } }) as React.ComponentProps<typeof ConfigDetail>;
  await render(<ConfigDetail {...props({ page: 'external-api', focusField: 'api-key', providerId: 'isolated-provider' })} />);
  await act(async () => {
    await Promise.resolve();
    view.update(<ConfigDetail {...props({ page: 'models' })} />);
  });
  expect(view.root.findByType('ModelPage').props.focus).toEqual({ item: 'models', field: undefined, providerId: undefined });
});

it.each(['device-network', 'external-api', 'models', 'workflows'] as const)('returns from %s through the real stack router to the settings home', async page => {
  const router = StackRouter({ initialRouteName: 'Config' });
  const options = { routeNames: ['Config', 'ConfigDetail'], routeParamList: {}, routeGetIdList: {} };
  let state = router.getInitialState(options);
  const navigate = (name: string, parameters: object) => {
    state = router.getRehydratedState(router.getStateForAction(state, CommonActions.navigate(name, parameters), options)!, options);
  };
  const homeProps = { ...configProps, navigation: { navigate } } as unknown as React.ComponentProps<typeof Config>;
  await render(<Config {...homeProps} />);
  await act(async () => {
    await Promise.resolve();
    view.root.findByProps({ testID: 'config-open-' + page }).props.onPress();
  });
  expect(state.routes[state.index]).toMatchObject({ name: 'ConfigDetail', params: { page } });
  const detailProps = { route: state.routes[state.index] } as unknown as React.ComponentProps<typeof ConfigDetail>;
  await act(async () => {
    await Promise.resolve();
    view.update(<ConfigDetail {...detailProps} />);
  });
  expect(view.root.findByType('ScrollView').props.testID).toBe('config-detail-' + page);
  state = router.getRehydratedState(router.getStateForAction(state, CommonActions.goBack(), options)!, options);
  expect(state.routes[state.index].name).toBe('Config');
  expect(state.routes).toHaveLength(1);
  await act(async () => {
    await Promise.resolve();
    view.update(<Config {...homeProps} />);
  });
  expect(view.root.findAllByType('ListItem')).toHaveLength(4);
  expect(mockSet).not.toHaveBeenCalled();
});
