import { type AgentDefinition, getBuiltinPersona, resolveWorkflowSettings, sharedWorkflowId } from 'memeloop/mobile';
import type { MobileAgentStorage } from '../../AgentStorageService';
import { resolveMobilePersona } from '../persona';
import { localizedMode, readMobileWorkflow, workflowFields, workflowKey } from '../workflows';

it('resolves the Persona setting before the device default and keeps named trees separate from the main tree', async () => {
  const builtin = getBuiltinPersona('memeloop:general-assistant')!;
  const profile: AgentDefinition = {
    ...builtin,
    id: 'mobile-review',
    contributions: {
      ...builtin.contributions,
      settings: { defaultSendMode: 'queue' },
      promptTrees: { review: [{ id: 'root', text: 'review' }], notes: [{ id: 'root', text: 'notes' }] },
    },
  };
  expect(profile.description).toBe(builtin.description);
  expect(resolveMobilePersona({ ...profile, description: '' }).description).toBe('');
  const delta = { contributions: { promptTrees: { review: [{ id: 'root', text: 'edited' }] } } };
  const storage = {
    getConversationMeta: () => Promise.resolve({ definitionId: profile.id, instanceDelta: delta }),
    getAgentDefinition: () => Promise.resolve(profile),
  } as unknown as MobileAgentStorage;
  expect(resolveMobilePersona(profile, delta).contributions).toMatchObject({
    prompts: builtin.contributions!.prompts,
    promptTrees: { review: [{ text: 'edited' }], notes: [{ text: 'notes' }] },
  });
  expect(await readMobileWorkflow(storage, 'local', { [sharedWorkflowId]: { defaultSendMode: 'interrupt' } })).toMatchObject({ defaultSendMode: 'queue' });
});

it('shares only explicit built-in defaults and isolates inline or absent workflows', () => {
  const builtin = { id: 'one', workflow: { kind: 'builtin' as const, id: 'builtin:agent-tool-loop/default' } };
  expect(workflowKey({ ...builtin, id: 'two' })).toBe(workflowKey(builtin));
  expect(workflowKey({ id: 'no-module' })).not.toBe(workflowKey(builtin));
  expect(workflowKey({ id: 'review', workflow: { kind: 'builtin', id: 'builtin:agent-agent-loop/quality-gate' } })).not.toBe(workflowKey(builtin));
  const source = { kind: 'source' as const, source: 'export default function* run() {}' };
  expect(workflowKey({ id: 'one', workflow: source })).not.toBe(workflowKey({ id: 'two', workflow: source }));
  expect(workflowKey({ id: 'one', workflow: { kind: 'specifier', specifier: 'project' } })).toBe('specifier:project');
});

it('derives valid defaults from custom send modes and hides unsupported host requirements', () => {
  const sendModes = [{ id: 'my-mode', label: 'My mode' }, { id: 'queue', label: 'Custom queue' }];
  const fields = workflowFields({
    sendModes,
    settings: {
      defaultSendMode: { type: 'select', label: 'Default', default: 'removed' },
      threshold: { type: 'number', format: 'percent', label: 'Threshold', default: 0.85 },
      noteHandoff: { type: 'boolean', label: 'Notes', requires: 'knowledge.readWrite' },
    },
  });
  expect(fields.noteHandoff).toBeUndefined();
  expect(fields.defaultSendMode.options).toEqual(sendModes);
  expect(resolveWorkflowSettings({ settings: fields }, { defaultSendMode: 'removed', threshold: 85 })).toEqual({ defaultSendMode: 'my-mode', threshold: 0.85 });
  expect(resolveWorkflowSettings({ settings: fields }, { threshold: 0.64 }).threshold).toBe(0.64);
  expect(workflowFields({ sendModes: sendModes.slice(0, 1) })).toEqual({});
  expect(workflowFields({})).toEqual({});
  expect(localizedMode(sendModes[1], key => `translated:${key}`)).toEqual(sendModes[1]);
  expect(localizedMode({ id: 'queue', label: 'Queue for next turn' }, key => `translated:${key}`)).toMatchObject({
    label: 'translated:Workflow.Queue',
    description: 'translated:Workflow.QueueHelp',
  });
});
