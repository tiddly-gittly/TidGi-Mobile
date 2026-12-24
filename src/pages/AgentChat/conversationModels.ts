import { type AgentDeviceRpcClient, type AgentModelConfig, assertAgentModelConfig, getBuiltinLoopProfiles, sameModelSelection, type SharedModelAccount } from 'memeloop/mobile';
import { mobileInstanceDelta } from '../../services/AgentLoopService/persona';
import type { MobileAgentStorage } from '../../services/AgentStorageService';
import type { AISettings } from '../../services/ExternalAPIService/config';

export interface ConversationModelOption {
  selection: AgentModelConfig;
  name: string;
  source: string;
}

export function modelOptions(
  settings: AISettings | undefined,
  localPeerId: string | undefined,
  localName: string,
  shared: readonly SharedModelAccount[],
): ConversationModelOption[] {
  return [
    ...(settings?.providers ?? []).flatMap(account =>
      account.models.map(model => ({
        name: model.name,
        source: `${localName} · ${account.name}`,
        selection: { ...(localPeerId && { ownerPeerId: localPeerId }), providerId: account.id, modelId: model.id },
      }))
    ),
    ...shared.flatMap(account =>
      account.models.map(model => ({
        name: account.catalogProvider?.models.find(item => item.id === model.modelId || item.id === model.wireModelId)?.name ?? model.wireModelId,
        source: `${account.ownerDisplayName} · ${account.catalogProvider?.name ?? account.providerId}`,
        selection: { ownerPeerId: account.ownerPeerId, providerId: account.providerId, modelId: model.modelId },
      }))
    ),
  ];
}

/** A phone's own pairing grants say nothing about what a different executor may use. */
export async function executionModelOptions(input: {
  client?: Pick<AgentDeviceRpcClient, 'listExecutionModels'>;
  conversationId: string;
  definitionId: string;
  signal: AbortSignal;
  localPeerId: string;
  localName: string;
  loadLocal: () => Promise<AISettings>;
  listShared: () => Promise<SharedModelAccount[]>;
}): Promise<ConversationModelOption[]> {
  const { client, conversationId, definitionId, signal, localPeerId, localName } = input;
  if (client) {
    const { accounts } = await client.listExecutionModels({ conversationId, definitionId }, { signal });
    signal.throwIfAborted();
    return modelOptions(undefined, localPeerId, localName, accounts);
  }
  const [settings, shared] = await Promise.all([input.loadLocal(), input.listShared()]);
  signal.throwIfAborted();
  return modelOptions(settings, localPeerId, localName, shared);
}

export async function defaultConversationModel(
  storage: MobileAgentStorage,
  definitionId: string,
  localPeerId: string,
  loadSettings: () => Promise<AISettings>,
): Promise<AgentModelConfig | undefined> {
  const definition = getBuiltinLoopProfiles().find(item => item.id === definitionId) ?? await storage.getAgentDefinition(definitionId);
  if (definition?.modelConfig) return definition.modelConfig;
  const selection = (await loadSettings()).defaultModel;
  return selection && { ...selection, ownerPeerId: selection.ownerPeerId ?? localPeerId };
}

export async function saveConversationModel(
  storage: MobileAgentStorage,
  conversationId: string,
  localPeerId: string,
  selection: AgentModelConfig,
  eventId: string,
  options?: { onlyIfUnset?: boolean; expected?: AgentModelConfig },
) {
  assertAgentModelConfig(selection);
  if (!selection.ownerPeerId) throw new Error('model_owner_required');
  const metadata = await storage.getConversationMeta(conversationId);
  if (!metadata) throw new Error('mobile_conversation_not_found');
  if (options?.expected || (options?.onlyIfUnset && metadata.instanceDelta?.modelConfig !== undefined)) {
    const existing = metadata.instanceDelta?.modelConfig;
    assertAgentModelConfig(existing);
    if (options.onlyIfUnset) return existing;
    if (!sameModelSelection(existing, options.expected)) throw new Error('conversation_model_changed');
  }
  await storage.appendLocalEvent({
    kind: 'metadataPatch',
    conversationId,
    originNodeId: localPeerId,
    eventId,
    timestamp: Date.now(),
    patch: { instanceDelta: { ...mobileInstanceDelta(metadata.instanceDelta), modelConfig: selection } },
  });
  return selection;
}
