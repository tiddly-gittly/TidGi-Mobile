import { type AgentDeviceRpcClient, effectiveToolPolicy } from 'memeloop/mobile';
import type { MobileAgentLoopService } from '../../services/AgentLoopService';
import { mobileDefinition, resolveMobilePersona } from '../../services/AgentLoopService/persona';
import type { MobileAgentStorage } from '../../services/AgentStorageService';

// Normalize only synced opt-outs. Executor restrictions are not editable
// preferences and must never be copied into a conversation metadata patch.
function conversationOptOuts(selection?: string[]) {
  return effectiveToolPolicy(undefined, undefined, selection)?.disabledTools ?? [];
}

function sameOptOuts(left: string[], right: string[]) {
  const ids = new Set(left);
  return ids.size === right.length && right.every(id => ids.has(id));
}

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
  const disabledTools = conversationOptOuts(meta.disabledTools);
  // Renaming must also work offline, without a model or an available execution host.
  const definition = client ? undefined : await mobileDefinition(storage, definitionId);
  const profile = definition && resolveMobilePersona(definition, meta.instanceDelta);
  signal.throwIfAborted();
  const groups = client
    ? await client.getConversationToolGroups({ conversationId }, { signal }).then(result => result.groups).catch(() => [])
    : await getLoopService().then(service => service.getConversationToolGroups(conversationId)).catch(() => []);
  signal.throwIfAborted();
  // Only the executor can advertise remote tools. Options configure tools, never register them.
  const tools = new Set(client ? groups : [...groups, ...profile?.toolPolicy?.allowedTools ?? [], ...disabledTools]);
  for (const id of profile?.toolPolicy?.disabledTools ?? []) tools.delete(id);
  const template = profile ? { definitionId, contributions: profile.contributions } : undefined;
  return { conversationId, definitionId, title, tools: [...tools], disabledTools, template, initial: { title, disabledTools } };
}

export type ConversationOptions = Awaited<ReturnType<typeof readConversationOptions>>;

export async function saveConversationOptions(storage: MobileAgentStorage, options: ConversationOptions, originNodeId: string, eventId: string) {
  const { conversationId, definitionId, initial } = options;
  const disabledTools = conversationOptOuts(options.disabledTools);
  const title = options.title.trim();
  const rename = options.title !== initial.title && title !== initial.title && title !== '';
  const changeTools = !sameOptOuts(disabledTools, initial.disabledTools);
  if (!rename && !changeTools) return;
  const meta = await storage.getConversationMeta(conversationId);
  if (!meta || meta.definitionId !== definitionId || (meta.lifecycle && meta.lifecycle.state !== 'active')) throw new Error('conversation_definition_changed');
  const current = conversationOptOuts(meta.disabledTools);
  if ((rename && meta.title !== initial.title) || (changeTools && !sameOptOuts(current, initial.disabledTools))) {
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
