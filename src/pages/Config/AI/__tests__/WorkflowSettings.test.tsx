import React from 'react';
import * as workflows from '../../../../services/AgentLoopService/workflows';
import { useConfigStore } from '../../../../store/config';
import { WorkflowSettings } from '../WorkflowSettings';

jest.mock('react-native', () => ({ View: 'View', StyleSheet: { create: (value: unknown) => value } }));
jest.mock('react-native-paper', () => ({ Text: 'Text', TextInput: 'TextInput', Switch: 'Switch', List: { Accordion: 'Accordion', Item: 'Item' } }));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('../AISettingsSelect', () => ({ AISettingsSelect: 'Select' }));
jest.mock('../../../../services/DeviceNetworkService', () => ({ deviceNetworkService: {} }));
jest.mock('../../../../services/DeviceNetworkService/useDeviceNetwork', () => ({
  useDeviceNetwork: () => ({ started: true, devices: [], initializing: false }),
}));
jest.mock('../useAISettings', () => ({
  useAISettings: () => ({
    settings: { providers: [{ id: 'account', name: 'Demo', models: [{ id: 'light', name: 'Light', wireModelId: 'small' }] }] },
  }),
}));
jest.mock('../../../../services/AgentStorageService', () => ({
  mobileAgentStorage: {
    listAgentDefinitions: () =>
      Promise.resolve([
        { id: 'legacy', name: 'Legacy', description: 'legacy' },
        { id: 'first', name: 'First', description: 'one', scriptReference: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' } },
        { id: 'second', name: 'Second', description: 'two', scriptReference: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' } },
        { id: 'named', name: 'Writer', description: 'inline', scriptReference: { kind: 'source', source: 'test', name: 'Editing workflow' } },
        { id: 'unnamed', name: 'Reviewer', description: 'other', scriptReference: { kind: 'specifier', specifier: 'internal:review' } },
        { id: 'hidden', name: 'Unavailable', description: 'hidden', scriptReference: { kind: 'source', source: 'test' } },
      ]),
  },
}));
jest.mock('../../../../utils/expoFileSystemStorage', () => {
  const values = new Map<string, unknown>();
  return {
    expoFileSystemStorage: {
      getItem: (key: string) => values.get(key),
      setItem: (key: string, value: unknown) => {
        values.set(key, JSON.parse(JSON.stringify(value)));
      },
    },
  };
});

interface TestNode {
  props: {
    label: string;
    title: string;
    description?: string;
    options: { label: string; value: string }[];
    value: string;
    onChange(value: string): void;
    onChangeText(value: string): void;
  };
  findAllByType(type: string): TestNode[];
}
interface TestView {
  root: TestNode;
  unmount(): void;
}
const { create, act } = jest.requireActual<{ create: (element: React.ReactElement) => TestView; act: (work: () => Promise<void>) => Promise<void> }>(
  require.resolve('react-test-renderer', { paths: [require.resolve('jest-expo/package.json')] }),
);

it('groups assistants by script and saves normalized defaults across workflow screen remounts', async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const inspect = workflows.inspectMobileWorkflow;
  jest.spyOn(workflows, 'inspectMobileWorkflow').mockImplementation((storage, profile) => {
    if (profile.id === 'hidden') {
      return Promise.resolve({ settings: { unavailable: { label: 'Unavailable', type: 'boolean', requires: 'knowledge.readWrite' } } });
    }
    if (profile.id === 'named' || profile.id === 'unnamed') {
      return Promise.resolve({ settings: { count: { label: 'Count', type: 'number', default: 1 } } });
    }
    return inspect(storage, profile);
  });
  let view!: TestView;
  const mount = async () => {
    await act(async () => {
      view = create(<WorkflowSettings />);
      await Promise.resolve();
    });
  };
  await mount();
  const select = (label: string) => view.root.findAllByType('Select').find(item => item.props.label === label)!.props;
  const threshold = () => view.root.findAllByType('TextInput').find(item => item.props.label === 'Workflow.Threshold (%)')!.props;
  const groups = view.root.findAllByType('Accordion');
  expect(groups.map(item => item.props.title)).toEqual(['Workflow.Builtin', 'Editing workflow', 'Reviewer']);
  expect(groups[0].props.description).toContain('First, Second');
  expect(groups[1].props.description).toBe('Writer');
  expect(groups[2].props.description).toBeUndefined();
  expect(select('Workflow.SmallModel').options[0]).toEqual({ value: '', label: 'Workflow.UseDefaultModel' });
  expect(view.root.findAllByType('Switch')).toHaveLength(0);
  expect(select('Workflow.DefaultSendMode').value).toBe('supplement');
  expect(threshold().value).toBe('85');
  await act(async () => {
    select('Workflow.DefaultSendMode').onChange('queue');
    select('Workflow.SmallModel').onChange(JSON.stringify(['account', 'light']));
    threshold().onChangeText('73');
    threshold().onChangeText('101');
    await Promise.resolve();
  });
  expect(useConfigStore.getState().workflowSettings['builtin:agent-tool-loop/default']).toEqual({ defaultSendMode: 'queue', threshold: 0.73 });
  expect(useConfigStore.getState().smallModel).toEqual({ providerId: 'account', modelId: 'light' });
  await act(async () => {
    view.unmount();
    await useConfigStore.persist.rehydrate();
  });
  await mount();
  expect(select('Workflow.DefaultSendMode').value).toBe('queue');
  expect(threshold().value).toBe('73');
  await act(async () => {
    view.unmount();
    await Promise.resolve();
  });
});
