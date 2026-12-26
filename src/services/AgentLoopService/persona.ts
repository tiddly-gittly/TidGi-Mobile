import {
  type AgentDefinition,
  assertAgentModelConfig,
  assertPersonaContributions,
  assertToolPolicy,
  assertWorkflowReference,
  getBuiltinPersona,
  type PromptSource,
  resolvePromptSource,
} from 'memeloop/mobile';
import type { MobileAgentStorage } from '../AgentStorageService';

type InstanceOverrides = PromptSource & Pick<AgentDefinition, 'modelConfig'>;

const overrideFields = {
  contributions: true,
  toolPolicy: true,
  workflowInputs: true,
  modelConfig: true,
} satisfies Record<keyof InstanceOverrides, true>;

const definitionFields = {
  ...overrideFields,
  id: true,
  name: true,
  description: true,
  version: true,
  workflow: true,
  extensions: true,
  permissions: true,
  schema: true,
  metadata: true,
  promptSchema: true,
  avatarUrl: true,
  heartbeat: true,
} satisfies Record<keyof AgentDefinition, true>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

/** Only local prompt and model inputs may override a definition in a conversation. */
function assertNativeFields(delta: unknown, fields: typeof overrideFields): asserts delta is Record<string, unknown> & InstanceOverrides {
  if (!isRecord(delta) || Reflect.ownKeys(delta).some(key => !Object.hasOwn(fields, key))) throw new TypeError('unsupported_agent_format');
  if (delta.modelConfig !== undefined) assertAgentModelConfig(delta.modelConfig);
  if (delta.contributions !== undefined) assertPersonaContributions(delta.contributions);
  if (delta.toolPolicy !== undefined) assertToolPolicy(delta.toolPolicy);
  const { workflowInputs } = delta;
  if (workflowInputs !== undefined && (!isRecord(workflowInputs) || Object.values(workflowInputs).some(value => typeof value !== 'string'))) {
    throw new TypeError('invalid_workflow_inputs');
  }
}

export function instanceOverrides(delta: Record<string, unknown> = {}) {
  assertNativeFields(delta, overrideFields);
  return delta;
}

export function assertMobileDefinition(value: unknown, id: string): asserts value is AgentDefinition {
  assertNativeFields(value, definitionFields);
  if (
    value.id !== id || !id.trim() || typeof value.name !== 'string' || !value.name.trim() || typeof value.description !== 'string' ||
    (value.version !== undefined && (typeof value.version !== 'string' || !value.version.trim()))
  ) throw new TypeError('invalid_mobile_definition');
  if (value.workflow !== undefined) assertWorkflowReference(value.workflow);
}

export async function mobileDefinition(storage: Pick<MobileAgentStorage, 'getAgentDefinition'>, id: string): Promise<AgentDefinition | null> {
  return getBuiltinPersona(id) ?? storage.getAgentDefinition(id);
}

export function resolveMobilePersona(
  definition: AgentDefinition,
  delta?: Record<string, unknown>,
  options: { disabledTools?: string[]; unavailableTools?: readonly string[] } = {},
): AgentDefinition {
  return {
    ...definition,
    ...resolvePromptSource(definition, instanceOverrides(delta), options.disabledTools, options.unavailableTools),
  };
}
