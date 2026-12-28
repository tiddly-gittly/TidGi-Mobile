import type { AgentDefinition } from 'memeloop/mobile';
import { assertMobileDefinition, instanceOverrides, resolveMobilePersona } from '../persona';

const minimal: AgentDefinition = { id: 'local', name: 'Local', description: '' };

it('preserves absent contributions and never invents a workflow or default prompt', () => {
  assertMobileDefinition(minimal, minimal.id);
  expect(resolveMobilePersona(minimal)).toStrictEqual(minimal);
  expect(resolveMobilePersona(minimal, { contributions: { prompts: [] } })).toStrictEqual({ ...minimal, contributions: { prompts: [] } });
});

it('merges settings, named overrides and private workflow inputs independently without changing the source', () => {
  const definition: AgentDefinition = {
    ...minimal,
    contributions: {
      prompts: [{ id: 'root', text: 'primary' }],
      promptTrees: { review: [{ id: 'root', text: 'review' }], other: [{ id: 'root', text: 'other' }] },
      settings: { enabled: true, threshold: 0.75 },
    },
    workflowInputs: { mode: 'base', location: 'private' },
  };
  const saved = JSON.stringify(definition);
  const delta = { contributions: { promptTrees: { review: [] }, settings: { enabled: false } }, workflowInputs: { mode: 'local' } };
  expect(resolveMobilePersona(definition, delta)).toStrictEqual({
    ...minimal,
    contributions: {
      prompts: [{ id: 'root', text: 'primary' }],
      promptTrees: { review: [], other: [{ id: 'root', text: 'other' }] },
      settings: { enabled: false, threshold: 0.75 },
    },
    workflowInputs: { mode: 'local', location: 'private' },
  });
  expect(JSON.stringify(definition)).toBe(saved);
});

it('keeps host exclusions through explicit selections, per-tool options, synced resets and missing worker support', () => {
  const approval = { mode: 'confirm', denyPatterns: ['private/*'] };
  const definition: AgentDefinition = {
    ...minimal,
    toolPolicy: {
      allowedTools: ['search', 'blocked'],
      disabledTools: ['blocked'],
      options: { search: { limit: 3, source: 'notes', approval }, other: { compact: true } },
    },
  };
  const delta = {
    toolPolicy: {
      allowedTools: ['search', 'blocked', 'extra'],
      disabledTools: ['private'],
      options: { search: { limit: 5, approval: { mode: 'auto' } }, extra: { approval: { mode: 'auto' }, scope: 'local' } },
    },
  };
  const profile = resolveMobilePersona(definition, delta, { disabledTools: [], unavailableTools: ['run-tool-script'] });
  expect(profile.toolPolicy).toStrictEqual({
    allowedTools: ['search'],
    disabledTools: ['blocked', 'private', 'run-tool-script'],
    options: { search: { limit: 5, source: 'notes', approval: { mode: 'confirm', denyPatterns: ['private/*'] } }, other: { compact: true }, extra: { scope: 'local' } },
  });
  expect(profile.contributions).toBeUndefined();
  expect(resolveMobilePersona(definition, { toolPolicy: { allowedTools: [] } }, { disabledTools: ['search'] }).toolPolicy).toMatchObject({
    allowedTools: [],
    disabledTools: ['blocked', 'search'],
  });
});

it('accepts the complete host definition but only editable fields as conversation overrides', () => {
  const editable = {
    modelConfig: { providerId: 'account', modelId: 'model' },
    workflowInputs: { scope: 'device' },
    contributions: { prompts: [], promptTrees: { review: [] } },
    toolPolicy: { disabledTools: ['search'] },
  };
  const host = {
    ...minimal,
    version: '1',
    workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' },
    metadata: { workspaceId: 'local' },
    extensions: [{ id: 'local-extension' }],
    permissions: { default: 'ask' },
    schema: {},
    promptSchema: {},
    avatarUrl: 'local-avatar',
    heartbeat: { enabled: false, intervalSeconds: 60, message: 'check' },
  } satisfies AgentDefinition;
  assertMobileDefinition({ ...host, ...editable }, minimal.id);
  expect(instanceOverrides(editable)).toBe(editable);
  for (const [key, value] of Object.entries(host)) {
    expect(() => instanceOverrides({ ...editable, [key]: value })).toThrow('unsupported_agent_format');
  }
});

it.each<Record<string, unknown>>([
  { unsupported: { prompts: [] } },
  { unknownSelector: { kind: 'builtin', id: 'ignored' } },
  { unknownList: ['search'] },
  { unrecognized: undefined },
  { constructor: 'inherited name' },
  { modelConfig: { providerId: 'missing-model' } },
  { contributions: { prompts: [{ id: 'same', children: [{ id: 'same' }] }] } },
  { contributions: { workflowInputs: { private: 'value' } } },
  { workflowInputs: { bad: false } },
  { toolPolicy: { options: { search: { enabled: true } } } },
  { toolPolicy: { options: { search: { toolId: 'search' } } } },
])('rejects incompatible data instead of adapting it: %j', invalid => {
  expect(() => {
    assertMobileDefinition({ ...minimal, ...invalid }, minimal.id);
  }).toThrow();
  expect(() => instanceOverrides(invalid)).toThrow();
});

it('validates the workflow on the definition and rejects an extra selector in the instance', () => {
  expect(() => {
    assertMobileDefinition({ ...minimal, workflow: { kind: 'source', source: '' } }, minimal.id);
  }).toThrow();
  expect(() => instanceOverrides({ workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' } })).toThrow();
});
