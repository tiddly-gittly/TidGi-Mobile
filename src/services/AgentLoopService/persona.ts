import { type AgentDefinition, getBuiltinPersonas, type LoopProfile, type Persona, type PersonaContributions, toStoredPersona } from 'memeloop/mobile';
import type { MobileAgentStorage } from '../AgentStorageService';

type FrameworkOverrides = Partial<NonNullable<LoopProfile['agentFrameworkConfig']>>;

// Descriptions are optional when authoring a preset, but the loop runner requires nonblank text.
function personaDescription({ name, description }: { name: string; description?: string }) {
  return description?.trim() || name;
}

/** Keep one editable tree; the SDK projects it onto the existing storage schema. */
export function storedMobilePersona(persona: Omit<Persona, 'description'> & { description?: string }): LoopProfile {
  return { ...toStoredPersona(persona), description: personaDescription(persona) };
}

export function builtinMobilePersonas(): LoopProfile[] {
  return getBuiltinPersonas().map(storedMobilePersona);
}

export async function mobileProfile(storage: Pick<MobileAgentStorage, 'getAgentDefinition'>, id: string) {
  const builtin = getBuiltinPersonas().find(item => item.id === id);
  if (builtin) return storedMobilePersona(builtin);
  const stored = await storage.getAgentDefinition(id);
  return stored ? toStoredPersona(stored) : null;
}

export function personaContributions(config?: FrameworkOverrides): PersonaContributions {
  const { prompts, promptTrees, settings } = config ?? {};
  return { ...(prompts && { prompts }), ...(promptTrees && { promptTrees }), ...(settings && { settings }) };
}

const legacyToolIds = new Map([
  ['builtin:conversation-send', 'conversation_send'],
  ['builtin:conversation-inbox-read', 'conversation_readMessages'],
  ['builtin:generate-image', 'generateImage'],
  ['builtin:update-avatar', 'updateAvatar'],
  ['builtin:tool-script', 'runToolScript'],
]);
const nativeTools = new Set(legacyToolIds.values());

export function isPersonaTool(id: unknown): id is string {
  return typeof id === 'string' && id.trim() !== '' && id !== 'fullReplacement' && id !== 'dynamicPosition';
}

function legacyLoopId(id: unknown) {
  return id === 'agent-tool-loop' || id === 'agent-agent-loop' ? id : undefined;
}

function frameworkOverrides(value: unknown, selection?: string[]): FrameworkOverrides | undefined {
  if (value === undefined) {
    if (!selection) return;
    value = {};
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_prompt_config');
  const config = value as FrameworkOverrides;
  if (config.disabledTools !== undefined && (!Array.isArray(config.disabledTools) || config.disabledTools.some(id => typeof id !== 'string'))) {
    throw new Error('invalid_disabled_tools');
  }
  // An explicit list (including []) supersedes old switches. Keep plugin options for re-enabling.
  const explicit = selection ?? config.disabledTools;
  const disabled = new Set(explicit?.filter(isPersonaTool));
  const plugins = config.plugins?.flatMap(plugin => {
    if (plugin.toolId === 'fullReplacement') return [];
    const toolId = plugin.toolId || legacyToolIds.get(plugin.id);
    if (!isPersonaTool(toolId) || plugin.enabled !== false) return [plugin];
    if (!explicit) disabled.add(toolId);
    if (Object.keys(plugin).every(key => key === 'id' || key === 'toolId' || key === 'enabled')) return [];
    const updated = { ...plugin };
    delete updated.enabled;
    return [updated];
  });
  return {
    ...config,
    ...(plugins && { plugins }),
    ...((explicit || disabled.size > 0) && { disabledTools: [...disabled] }),
  };
}

/** Upgrade only the next local edit. Never rewrite synchronized event payloads in place. */
export function mobileInstanceDelta(delta: Record<string, unknown> = {}) {
  const { agentFrameworkID, agentFrameworkConfig, ...rest } = delta;
  const loopId = legacyLoopId(agentFrameworkID);
  const config = frameworkOverrides(agentFrameworkConfig);
  return {
    ...rest,
    ...(rest.loopId === undefined && loopId && { loopId }),
    ...(config && { agentFrameworkConfig: config }),
  };
}

export function resolveMobilePersona(
  profile: LoopProfile & { agentFrameworkID?: unknown },
  delta?: Record<string, unknown>,
  options: { disabledTools?: string[]; unavailableTools?: readonly string[] } = {},
) {
  const { agentFrameworkID, agentFrameworkConfig, ...persona } = toStoredPersona(profile);
  const loopId = profile.loopId ?? legacyLoopId(agentFrameworkID);
  const base = frameworkOverrides(agentFrameworkConfig);
  const overrides = frameworkOverrides(delta?.agentFrameworkConfig, options.disabledTools);
  const disabled = new Set([...base?.disabledTools ?? [], ...overrides?.disabledTools ?? [], ...options.unavailableTools ?? []]);
  for (const plugin of profile.plugins ?? []) {
    const id = legacyToolIds.get(plugin.id);
    if (id && plugin.enabled === false) disabled.add(id);
  }
  const agentTools = (profile.agentTools ?? []).filter(tool => tool.toolId !== 'fullReplacement');
  for (const tool of agentTools) {
    if (tool.enabled === false && isPersonaTool(tool.toolId)) disabled.add(tool.toolId);
  }
  const systemPrompt = profile.systemPrompt ?? '';
  const framework = base || overrides || disabled.size > 0
    ? {
      prompts: systemPrompt ? [{ id: 'system', role: 'system' as const, text: systemPrompt }] : [],
      ...base,
      ...overrides,
      ...(overrides?.promptTrees && { promptTrees: { ...base?.promptTrees, ...overrides.promptTrees } }),
      ...(overrides?.settings && { settings: { ...base?.settings, ...overrides.settings } }),
      // Nested script calls also build prompt hooks. Host tool switches aren't prompt plugins.
      plugins: (overrides?.plugins ?? base?.plugins ?? []).filter(plugin => !disabled.has(plugin.toolId) && !nativeTools.has(plugin.toolId)),
      ...(disabled.size > 0 && { disabledTools: [...disabled] }),
    }
    : undefined;
  return {
    ...persona,
    description: personaDescription(persona),
    ...(loopId && { loopId }),
    systemPrompt,
    tools: (profile.tools ?? []).filter(id => id !== 'fullReplacement'),
    version: profile.version ?? '1',
    ...(framework && { agentFrameworkConfig: framework }),
    ...(profile.agentTools && { agentTools }),
  } satisfies AgentDefinition;
}
