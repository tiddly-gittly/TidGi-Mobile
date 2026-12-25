import type { AgentDeviceRpcClient } from 'memeloop/mobile';
import type { MobileAgentLoopService } from '../../services/AgentLoopService';
import { isPersonaTool, mobileInstanceDelta, mobileProfile, personaContributions, resolveMobilePersona } from '../../services/AgentLoopService/persona';
import type { MobileAgentStorage } from '../../services/AgentStorageService';

export async function readConversationOptions(
  storage: MobileAgentStorage,
  conversationId: string,
  signal: AbortSignal,
  getLoopService: () => Promise<Pick<MobileAgentLoopService, 'getConversationToolGroups'>>,
  client?: Pick<AgentDeviceRpcClient, 'getConversationToolGroups'>,
) {
  const meta = await storage.getConversationMeta(conversationId, { signal });
  if (!meta) throw new Error('mobile_conversation_not_found');
  const { definitionId, title } = meta;
  const config = mobileInstanceDelta(meta.instanceDelta).agentFrameworkConfig;
  const disabledTools = meta.disabledTools ?? config?.disabledTools ?? [];
  // Renaming must also work offline, without a model or an available execution host.
  const profile = client ? undefined : await mobileProfile(storage, definitionId);
  signal.throwIfAborted();
  const groups = client
    ? await client.getConversationToolGroups({ conversationId }, { signal }).then(result => result.groups).catch(() => [])
    : await getLoopService().then(service => service.getConversationToolGroups(conversationId)).catch(() => []);
  signal.throwIfAborted();
  const tools = new Set([
    ...groups,
    ...profile?.tools ?? [],
    ...profile?.agentTools?.map(tool => tool.toolId) ?? [],
    ...(client ? [] : config?.plugins ?? profile?.agentFrameworkConfig?.plugins ?? []).map(plugin => plugin.toolId),
    ...(client ? [] : disabledTools),
  ].filter(isPersonaTool));
  if (profile) {
    for (const id of resolveMobilePersona(profile).agentFrameworkConfig?.disabledTools ?? []) tools.delete(id);
  }
  const template = profile ? { definitionId, ...personaContributions(resolveMobilePersona(profile, meta.instanceDelta).agentFrameworkConfig) } : undefined;
  return { conversationId, definitionId, title, tools: [...tools], disabledTools, template, initial: { title, disabledTools } };
}

export type ConversationOptions = Awaited<ReturnType<typeof readConversationOptions>>;

export async function saveConversationOptions(storage: MobileAgentStorage, options: ConversationOptions, originNodeId: string, eventId: string) {
  const { conversationId, definitionId, initial, disabledTools } = options;
  const title = options.title.trim();
  const rename = options.title !== initial.title && title !== initial.title && title !== '';
  const changeTools = disabledTools.length !== initial.disabledTools.length || disabledTools.some(id => !initial.disabledTools.includes(id));
  if (!rename && !changeTools) return;
  const meta = await storage.getConversationMeta(conversationId);
  if (!meta || meta.definitionId !== definitionId || (meta.lifecycle && meta.lifecycle.state !== 'active')) throw new Error('conversation_definition_changed');
  const current = meta.disabledTools ?? mobileInstanceDelta(meta.instanceDelta).agentFrameworkConfig?.disabledTools ?? [];
  if ((rename && meta.title !== initial.title) || (changeTools && JSON.stringify(current) !== JSON.stringify(initial.disabledTools))) {
    throw new Error('conversation_settings_changed');
  }
  await storage.appendLocalEvent({
    kind: 'metadataPatch',
    conversationId,
    originNodeId,
    eventId,
    timestamp: Date.now(),
    patch: {
      ...(rename && { title }),
      ...(changeTools && { disabledTools }),
    },
  });
}
