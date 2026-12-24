import { type AgentDeviceRpcClient, defaultWorkflowCapabilities, getBuiltinLoopProfiles, sharedWorkflowId } from 'memeloop/mobile';
import type { MobileAgentLoopService } from '../../services/AgentLoopService';
import { isPersonaTool, mobileInstanceDelta, resolveMobilePersona } from '../../services/AgentLoopService/persona';
import { workflowKey } from '../../services/AgentLoopService/workflows';
import type { MobileAgentStorage } from '../../services/AgentStorageService';

export async function readConversationOptions(
  storage: MobileAgentStorage,
  conversationId: string,
  signal: AbortSignal,
  getLoopService: () => Promise<Pick<MobileAgentLoopService, 'getConversationToolGroups'>>,
  client?: Pick<AgentDeviceRpcClient, 'getDefinitions'>,
) {
  const meta = await storage.getConversationMeta(conversationId, { signal });
  if (!meta) throw new Error('mobile_conversation_not_found');
  const { definitionId, title } = meta;
  const config = mobileInstanceDelta(meta.instanceDelta).agentFrameworkConfig;
  const disabledTools = config?.disabledTools ?? [];
  // Renaming must also work offline, without a model or an available execution host.
  const profile = client
    ? await client.getDefinitions({}, { signal }).then(result => result.definitions.find(item => item.id === definitionId)).catch(() => undefined)
    : getBuiltinLoopProfiles().find(item => item.id === definitionId) ?? await storage.getAgentDefinition(definitionId);
  // The remote inspection RPC doesn't report host tools. Only use known shared defaults there.
  const shared = profile && workflowKey(profile) === sharedWorkflowId;
  signal.throwIfAborted();
  const groups = client
    ? shared ? defaultWorkflowCapabilities.defaultTools : []
    : await getLoopService().then(service => service.getConversationToolGroups(conversationId)).catch(() => []);
  signal.throwIfAborted();
  const tools = new Set([
    ...groups ?? [],
    ...profile?.tools ?? [],
    ...profile?.agentTools?.map(tool => tool.toolId) ?? [],
    ...(config?.plugins ?? profile?.agentFrameworkConfig?.plugins ?? []).map(plugin => plugin.toolId),
    ...disabledTools,
  ].filter(isPersonaTool));
  if (profile) {
    for (const id of resolveMobilePersona(profile).agentFrameworkConfig?.disabledTools ?? []) tools.delete(id);
  }
  return { conversationId, definitionId, title, tools: [...tools], disabledTools, initial: { title, disabledTools } };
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
  const config = mobileInstanceDelta(meta.instanceDelta).agentFrameworkConfig;
  if ((rename && meta.title !== initial.title) || (changeTools && JSON.stringify(config?.disabledTools ?? []) !== JSON.stringify(initial.disabledTools))) {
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
      ...(changeTools && { instanceDelta: mobileInstanceDelta(meta.instanceDelta, disabledTools) }),
    },
  });
}
