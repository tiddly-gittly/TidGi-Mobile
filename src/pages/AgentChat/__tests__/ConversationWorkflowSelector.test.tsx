import React from 'react';
import { mobileAgentStorage } from '../../../services/AgentStorageService';
import { ConversationWorkflowSelector } from '../ConversationWorkflowSelector';

jest.mock('react-native', () => ({ Alert: { alert: jest.fn() } }));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('../../../services/AgentStorageService', () => ({ mobileAgentStorage: { listAgentDefinitions: jest.fn() } }));
jest.mock('../../Config/AI/AISettingsSelect', () => ({ AISettingsSelect: 'Select' }));

interface TestRenderer {
  root: { findAllByType(type: string): Array<{ props: React.ComponentProps<typeof import('../../Config/AI/AISettingsSelect').AISettingsSelect> }> };
  unmount(): void;
}
const { create, act } = jest.requireActual<{
  create: (element: React.ReactElement) => TestRenderer;
  act: (callback: () => void) => PromiseLike<void>;
}>(require.resolve('react-test-renderer', { paths: [require.resolve('jest-expo/package.json')] }));

it('hides duplicate and out-of-scope workflows and switches by script on the existing conversation', async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const shared = { id: 'duplicate', name: 'Another prompt', description: 'Duplicate', workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' } };
  const review = {
    id: 'review',
    name: 'Reviewer',
    description: 'Review',
    workflow: { kind: 'builtin', id: 'builtin:agent-agent-loop/quality-gate' },
  };
  const switchWorkflow = jest.fn().mockResolvedValue(undefined);
  const render = async (profiles: unknown[]) => {
    (mobileAgentStorage.listAgentDefinitions as jest.Mock).mockResolvedValue(profiles);
    let view!: TestRenderer;
    await act(() => {
      view = create(
        <ConversationWorkflowSelector
          conversationId='existing'
          localPeerId='phone'
          definitionId='memeloop:general-assistant'
          switchWorkflow={switchWorkflow}
          disabled={false}
        />,
      );
    });
    return view;
  };
  const hidden = await render([
    shared,
    { ...review, metadata: { workspaceId: 'other' } },
    { id: 'missing', name: 'No workflow', description: '' },
    { ...review, id: 'inline', workflow: { kind: 'source', source: 'export default function* run() {}' } },
    { ...review, id: 'external', workflow: { kind: 'specifier', specifier: 'review' } },
  ]);
  const selectors = hidden.root.findAllByType('Select');
  expect(selectors).toHaveLength(1);
  expect(selectors[0].props.label).toBe('Persona.Label');
  expect(selectors[0].props.options).toContainEqual({ value: shared.id, label: shared.name });
  expect(selectors[0].props.options.some(item => item.value === review.id)).toBe(false);
  for (const id of ['missing', 'inline', 'external']) expect(selectors[0].props.options.some(item => item.value === id)).toBe(false);
  await act(() => {
    selectors[0].props.onChange(shared.id);
  });
  expect(switchWorkflow).toHaveBeenCalledWith('existing', 'phone', 'memeloop:general-assistant', 'duplicate');
  switchWorkflow.mockClear();
  await act(() => {
    hidden.unmount();
  });
  const visible = await render([shared, review]);
  const { props } = visible.root.findAllByType('Select')[0];
  expect(props).toMatchObject({ compact: true, label: 'Workflow.Label', value: shared.workflow.id });
  expect(props.options).toHaveLength(2);
  await act(() => {
    props.onChange(review.workflow.id);
    props.onChange(review.workflow.id);
  });
  expect(switchWorkflow).toHaveBeenCalledTimes(1);
  expect(switchWorkflow).toHaveBeenCalledWith('existing', 'phone', 'memeloop:general-assistant', 'review');
  await act(() => {
    visible.unmount();
  });
});
