const mockNavigate = jest.fn();
jest.mock('@react-navigation/native', () => ({ useNavigation: () => ({ navigate: mockNavigate }) }));
import React from 'react';
import { loadAISettings, loadExternalAPIConfig } from '../../../../services/ExternalAPIService/config';
import { ConfigFocusContext } from '../../focus';
import { AIModelSettings } from '../AIModelSettings';
import { AIProviderSettings } from '../AIProviderSettings';
jest.mock('../../../../services/DeviceNetworkService', () => ({ deviceNetworkService: {} }));
const mockDevices: { peerId: string; trusted: boolean; trustMode: string; reachability: { state: string }; lastSeen: number }[] = [];
jest.mock('../../../../services/DeviceNetworkService/useDeviceNetwork', () => ({
  useDeviceNetwork: () => ({ started: true, devices: mockDevices, initializing: false }),
}));
const mockListShared = jest.fn<Promise<unknown[]>, []>().mockResolvedValue([]);
jest.mock('../../../../store/config', () => ({ useConfigStore: () => ({}) }));
jest.mock('memeloop/mobile', () => ({
  ...jest.requireActual<typeof import('memeloop/mobile')>('memeloop/mobile'),
  listSharedModelAccounts: () => mockListShared(),
}));
jest.mock('../AISettingsSelect', () => {
  const React = jest.requireActual<typeof import('react')>('react');
  return { AISettingsSelect: (props: object) => React.createElement('AISettingsSelect', props) };
});
jest.mock('react-native', () => ({ View: 'View', StyleSheet: { create: (value: unknown) => value }, Alert: { alert: jest.fn() } }));
const mockValues = new Map<string, string>();
jest.mock('../../../../services/ExternalAPIService/settingsStorage', () => ({
  aiSettingsMetadataStorage: {
    read: () => Promise.resolve(mockValues.get('metadata') ?? null),
    write: (value: string) => {
      mockValues.set('metadata', value);
    },
    remove: () => {
      mockValues.delete('metadata');
    },
  },
}));
jest.mock('expo-secure-store', () => ({
  getItemAsync: (key: string) => Promise.resolve(mockValues.get(key) ?? null),
  setItemAsync: (key: string, value: string) => {
    mockValues.set(key, value);
    return Promise.resolve();
  },
  deleteItemAsync: (key: string) => Promise.resolve(mockValues.delete(key)),
}));
jest.mock('../../../../services/SecureIdService', () => {
  let count = 0;
  let credential = 0;
  return { createSecureDurableId: (namespace: string) => namespace === 'credential' ? `credential:${++credential}` : `${namespace}:${++count}` };
});
jest.mock(
  '../../../../services/ModelCatalogService',
  () => ({ loadCachedModelCatalog: () => Promise.resolve({ providers: [] }), refreshModelCatalog: () => Promise.resolve({ providers: [] }) }),
);
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('react-native-paper', () => {
  const React = jest.requireActual<typeof import('react')>('react');
  return Object.fromEntries(['Button', 'Chip', 'Text', 'TextInput', 'SegmentedButtons'].map(name => [name, (props: object) => React.createElement(name, props)]));
});
interface TestNode {
  props: {
    value?: string;
    options: { value: string; label: string }[];
    label: string;
    children: string;
    selected: boolean;
    onChangeText(value: string): void;
    onValueChange(value: string): void;
    onChange(value: string): void;
    onPress(): void;
  };
  findAllByType(type: string): TestNode[];
  findByType(type: string): TestNode;
}
interface TestView {
  root: TestNode;
  update(element: React.ReactElement): void;
  unmount(): void;
}
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { create, act } = jest.requireActual<{ create: (element: React.ReactElement) => TestView; act: (work: () => Promise<void>) => Promise<void> }>(
  require.resolve('react-test-renderer', { paths: [require.resolve('jest-expo/package.json')] }),
);

it('saves human fields through both screens and uses the default model after remount', async () => {
  mockValues.clear();
  let view!: ReturnType<typeof create>;
  await act(async () => {
    await Promise.resolve();
    view = create(
      <ConfigFocusContext.Provider value={{ providerId: 'selected', field: 'api-key' }}>
        <AIProviderSettings />
      </ConfigFocusContext.Provider>,
    );
  });
  const change = async (label: string, value: string) => {
    await act(async () => {
      await Promise.resolve();
      view.root.findAllByType('TextInput').find((item: { props: { label: string } }) => item.props.label === label)!.props.onChangeText(value);
    });
  };
  const press = async (label: string) => {
    await act(async () => {
      await Promise.resolve();
      view.root.findAllByType('Button').find((item: { props: { children: string } }) => item.props.children === label)!.props.onPress();
    });
  };
  expect(view.root.findAllByType('AISettingsSelect')).toHaveLength(0);
  expect(view.root.findAllByType('Button').some(item => item.props.children === 'AISettings.AddProvider')).toBe(false);
  await change('AISettings.ProviderName', 'Personal account');
  await change('ExternalAPI.BaseURL', 'https://example.test');
  await change('ExternalAPI.APIKey', 'secret');
  await press('AISettings.SaveProvider');
  expect((await loadAISettings()).providers[0]).toMatchObject({ name: 'Personal account', id: 'provider-1' });
  await press('AISettings.ConfigureModels');
  expect(mockNavigate).toHaveBeenCalledWith('ConfigDetail', { page: 'models', providerId: 'provider-1' });
  await act(async () => {
    await Promise.resolve();
    view.unmount();
    view = create(<AIModelSettings />);
  });
  await change('AISettings.ModelName', 'Reasoning model');
  await change('AISettings.ProviderModelName', 'vendor/reasoning-v9');
  await change('Workflow.Limit_context', '258000');
  await act(async () => {
    await Promise.resolve();
    view.root.findByType('SegmentedButtons').props.onValueChange('responses');
  });
  await press('AISettings.SaveModel');
  expect((await loadAISettings()).providers[0].models[0].limit).toEqual({ context: 258000 });
  expect(await loadExternalAPIConfig()).toMatchObject({ providerId: 'provider-1', modelId: 'model-2', wireModelId: 'vendor/reasoning-v9', apiMode: 'responses' });
  await act(async () => {
    await Promise.resolve();
    view.unmount();
    view = create(<AIModelSettings />);
  });
  const defaultSelector = view.root.findAllByType('AISettingsSelect').find(item => item.props.label === 'AISettings.DefaultModel')!;
  expect(defaultSelector.props.options.find(item => item.value === defaultSelector.props.value)?.label).toContain('Reasoning model');
  expect(view.root.findAllByType('TextInput').map((item: { props: { label: string } }) => item.props.label)).toEqual([
    'AISettings.ModelName',
    'AISettings.ProviderModelName',
    'Workflow.Limit_context',
    'Workflow.Limit_input',
    'Workflow.Limit_output',
  ]);
  await act(async () => {
    await Promise.resolve();
    view.unmount();
  });
});

it('opens the provider and existing model named by a remediation target', async () => {
  mockValues.clear();
  mockValues.set(
    'memeloop_ai_settings_v2',
    JSON.stringify({
      version: 2,
      providers: [
        { id: 'first', name: 'First', baseURL: 'https://first.test/v1', apiKey: 'secret', models: [] },
        {
          id: 'target',
          name: 'Target',
          baseURL: 'https://target.test/v1',
          apiKey: 'secret',
          models: [
            { id: 'm1', name: 'First model', wireModelId: 'first-wire', apiMode: 'responses' },
            { id: 'm2', name: 'Target model', wireModelId: 'target-wire', apiMode: 'responses' },
          ],
        },
      ],
    }),
  );
  let view: TestView;
  await act(async () => {
    await Promise.resolve();
    view = create(
      <ConfigFocusContext.Provider value={{ providerId: 'target', modelId: 'm2', field: 'model' }}>
        <AIModelSettings />
      </ConfigFocusContext.Provider>,
    );
  });
  expect(view!.root.findAllByType('TextInput').find(item => item.props.label === 'AISettings.ProviderModelName')?.props.value).toBe('target-wire');
  await act(async () => {
    await Promise.resolve();
    view.unmount();
    view = create(
      <ConfigFocusContext.Provider value={{ providerId: 'target', field: 'api-key' }}>
        <AIProviderSettings />
      </ConfigFocusContext.Provider>,
    );
  });
  expect(view!.root.findAllByType('TextInput').find(item => item.props.label === 'AISettings.ProviderName')?.props.value).toBe('Target');
  await act(async () => {
    await Promise.resolve();
    view.unmount();
  });
});

it('refreshes a shared default on reconnect and ignores heartbeats', async () => {
  mockValues.clear();
  mockListShared.mockClear();
  mockDevices.push({ peerId: 'desktop', trusted: true, trustMode: 'local-pairing', reachability: { state: 'offline' }, lastSeen: 1 });
  let view!: TestView;
  await act(async () => {
    view = create(<AIModelSettings />);
    await Promise.resolve();
  });
  expect(view.root.findAllByType('AISettingsSelect')).toHaveLength(0);
  mockListShared.mockResolvedValueOnce([{
    ownerPeerId: 'desktop',
    ownerDisplayName: 'Windows',
    providerId: 'shared',
    models: [{ modelId: 'flash', wireModelId: 'Flash' }],
  }]);
  mockDevices[0].reachability.state = 'online';
  await act(async () => {
    view.update(<AIModelSettings />);
    await Promise.resolve();
  });
  mockDevices[0].lastSeen++;
  await act(async () => {
    view.update(<AIModelSettings />);
    await Promise.resolve();
  });
  expect(mockListShared).toHaveBeenCalledTimes(2);
  const picker = view.root.findAllByType('AISettingsSelect').find(item => item.props.label === 'AISettings.DefaultModel')!;
  expect(picker.props.options[0].label).toBe('Flash');
  await act(async () => {
    picker.props.onChange(picker.props.options[0].value);
    await Promise.resolve();
  });
  expect(await loadAISettings()).toMatchObject({ providers: [], defaultModel: { ownerPeerId: 'desktop', providerId: 'shared', modelId: 'flash' } });
  mockDevices.length = 0;
  await act(async () => {
    view.unmount();
    await Promise.resolve();
  });
});

it('offers a working provider setup action instead of empty model selectors', async () => {
  mockValues.clear();
  mockNavigate.mockClear();
  let view: TestView;
  await act(async () => {
    await Promise.resolve();
    view = create(<AIModelSettings />);
  });
  expect(view!.root.findAllByType('AISettingsSelect')).toHaveLength(0);
  await act(async () => {
    await Promise.resolve();
    view.root.findAllByType('Button').find(item => item.props.children === 'AISettings.AddProvider')!.props.onPress();
  });
  expect(mockNavigate).toHaveBeenCalledWith('ConfigDetail', { page: 'external-api' });
  await act(async () => {
    await Promise.resolve();
    view.unmount();
  });
});
