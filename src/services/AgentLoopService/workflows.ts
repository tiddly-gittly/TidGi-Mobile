import {
  type LoopProfile,
  type LoopScriptCapabilities,
  resolveAgentLoopCapabilities,
  resolveWorkflowSettings,
  sharedWorkflowId,
  type WorkflowSendMode,
  type WorkflowSetting,
  type WorkflowSettings,
} from 'memeloop/mobile';
import type { MobileAgentStorage } from '../AgentStorageService';
import { builtinMobilePersonas, mobileProfile, resolveMobilePersona } from './persona';

/** Script inspection is independent of credentials, provider setup and run recovery. */
export function inspectMobileWorkflow(storage: MobileAgentStorage, profile: LoopProfile, conversationId?: string) {
  return resolveAgentLoopCapabilities({
    storage,
    resolveAgentDefinition: () => Promise.resolve(resolveMobilePersona(profile)),
  }, { definitionId: profile.id, conversationId });
}

export async function readMobileWorkflow(
  storage: MobileAgentStorage,
  conversationId: string,
  preferences: Readonly<Record<string, WorkflowSettings>>,
) {
  const metadata = await storage.getConversationMeta(conversationId);
  if (!metadata) throw new Error('mobile_conversation_not_found');
  const definition = await mobileProfile(storage, metadata.definitionId);
  if (!definition) throw new Error('mobile_agent_definition_not_found');
  const profile: LoopProfile = resolveMobilePersona(definition, metadata.instanceDelta);
  const capabilities = await inspectMobileWorkflow(storage, profile, conversationId);
  const preferred = resolveWorkflowSettings(capabilities, preferences[workflowKey(profile)], (profile.contributions ?? profile.agentFrameworkConfig)?.settings).defaultSendMode;
  return {
    goal: capabilities.goal === true,
    sendModes: capabilities.sendModes,
    defaultSendMode: typeof preferred === 'string' ? preferred : undefined,
  };
}

export function workflowKey(profile: Pick<LoopProfile, 'id' | 'loopId' | 'scriptReference'>): string {
  const reference = profile.scriptReference;
  if (reference?.kind === 'source') return `profile:${profile.id}`;
  if (reference?.kind === 'specifier') return `specifier:${reference.specifier}`;
  if (reference) return reference.id;
  return !profile.loopId || profile.loopId === 'agent-tool-loop' ? sharedWorkflowId : `legacy:${profile.loopId}`;
}

export interface MobileWorkflowChoice {
  key: string;
  definitionId: string;
  persona: string;
}

/** Mobile has no selected wiki or source approval gate. Only offer admitted, global bundled scripts. */
export async function mobilePersonaChoices(storage: MobileAgentStorage, currentDefinitionId: string): Promise<MobileWorkflowChoice[]> {
  // Match the runtime's builtin-first resolution, including when a stored prompt shares its script.
  const profiles = new Map(builtinMobilePersonas().map(profile => [profile.id, profile]));
  for (const profile of await storage.listAgentDefinitions()) {
    if (!profiles.has(profile.id)) profiles.set(profile.id, profile);
  }
  const choices = new Map<string, MobileWorkflowChoice>();
  for (const profile of profiles.values()) {
    if (profile.id.startsWith('temp-') || !profile.name) continue;
    if (profile.metadata?.workspaceId != null || profile.metadata?.workspaceName != null) continue;
    const key = workflowKey(profile);
    if (profile.scriptReference?.kind !== 'builtin' && key !== sharedWorkflowId) continue;
    choices.set(profile.id, { key, definitionId: profile.id, persona: profile.name });
  }
  if (choices.size < 2) return [];
  const admitted: MobileWorkflowChoice[] = [];
  for (const choice of choices.values()) {
    const profile = profiles.get(choice.definitionId)!;
    if (await inspectMobileWorkflow(storage, profile).catch(() => undefined)) admitted.push(choice);
  }
  return admitted.length > 1 && admitted.some(choice => choice.definitionId === currentDefinitionId) ? admitted : [];
}

export function groupMobileWorkflows(choices: MobileWorkflowChoice[], currentDefinitionId: string) {
  const groups = new Map<string, MobileWorkflowChoice>();
  for (const choice of choices) {
    if (!groups.has(choice.key) || choice.definitionId === currentDefinitionId) groups.set(choice.key, choice);
  }
  return [...groups.values()];
}

export function workflowFields(capabilities: LoopScriptCapabilities): Record<string, WorkflowSetting> {
  const fields = Object.fromEntries(Object.entries(capabilities.settings ?? {}).filter(([, field]) => !field.requires));
  const modes = capabilities.sendModes ?? [];
  if (modes.length > 1) {
    const field = Object.hasOwn(fields, 'defaultSendMode') ? fields.defaultSendMode : undefined;
    fields.defaultSendMode = {
      type: 'select',
      label: field?.label ?? 'Default send mode',
      default: modes.find(mode => mode.id === field?.default)?.id ?? modes[0].id,
      options: modes,
    };
  } else {
    delete fields.defaultSendMode;
  }
  return fields;
}

const builtinLabels = new Map([
  ['Supplement this turn', 'Workflow.Supplement'],
  ['Queue for next turn', 'Workflow.Queue'],
  ['Interrupt and send', 'Workflow.Interrupt'],
  ['Compact before sending', 'Workflow.CompactFirst'],
  ['Default send mode', 'Workflow.DefaultSendMode'],
  ['Automatic compaction threshold', 'Workflow.Threshold'],
  ['Manual compaction model', 'Workflow.ManualModel'],
  ['Title model', 'Workflow.SmallModel'],
  ['Current model', 'Workflow.CurrentModel'],
]);

export function workflowLabel(label: string, translate: (key: string) => string): string {
  const key = builtinLabels.get(label);
  return key ? translate(key) : label;
}

export function localizedMode(mode: WorkflowSendMode, translate: (key: string) => string): WorkflowSendMode {
  const label = workflowLabel(mode.label, translate);
  const key = builtinLabels.get(mode.label);
  const description = mode.description ?? (key ? translate(`${key}Help`) : undefined);
  return { ...mode, label, ...(description ? { description } : {}) };
}
