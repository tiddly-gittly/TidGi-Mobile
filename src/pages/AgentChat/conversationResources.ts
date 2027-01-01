import type { ConversationResource, ConversationResources } from 'memeloop/mobile';
import type { MobileAgentStorage } from '../../services/AgentStorageService';
import { createSecureDurableId } from '../../services/SecureIdService';

type Storage = Pick<MobileAgentStorage, 'getConversationMeta' | 'appendLocalEvent'>;
export type ResourceChange = { action: 'attach' | 'default' | 'remove' | 'clear'; item: ConversationResource };

export function resourceKey(item: ConversationResource) {
  return JSON.stringify([item.nodeId, item.type, item.type === 'folder' ? item.path : item.workspaceId]);
}

export function resourceDefault(meta: ConversationResources, type: ConversationResource['type']): ConversationResource | undefined {
  if (type === 'folder' && meta.folder) return { ...meta.folder, type };
  if (type === 'wiki' && meta.wiki) return { ...meta.wiki, type };
}

export async function readConversationResources(storage: Storage, conversationId: string, signal?: AbortSignal): Promise<ConversationResources> {
  const meta = await storage.getConversationMeta(conversationId, { signal });
  if (!meta || (meta.lifecycle && meta.lifecycle.state !== 'active')) throw new Error('conversation_unavailable');
  const resources = new Map((meta.resources ?? []).map(item => [resourceKey(item), item]));
  return { folder: meta.folder, wiki: meta.wiki, resources: [...resources.values()] };
}

/** The resource list is one metadata field. Merge against the latest storage snapshot, not the dialog's copy. */
export async function saveConversationResource(
  storage: Storage,
  conversationId: string,
  localPeerId: string,
  { action, item }: ResourceChange,
) {
  const meta = await readConversationResources(storage, conversationId);
  const current = resourceDefault(meta, item.type);
  const key = resourceKey(item);
  const isDefault = current && resourceKey(current) === key;
  const attached = new Map(meta.resources?.map(entry => [resourceKey(entry), entry]));
  const patch: ConversationResources = {};
  if (action === 'clear') {
    if (!isDefault) throw new Error('conversation_default_changed');
    patch[item.type] = null;
  } else if (action === 'remove') {
    if (attached.delete(key)) patch.resources = [...attached.values()];
  } else {
    const existing = attached.get(key);
    if (!existing || (item.name && item.name !== existing.name)) {
      attached.set(key, item);
      patch.resources = [...attached.values()];
    }
    if (action === 'default' && !isDefault) {
      if (item.type === 'wiki') patch.wiki = { nodeId: item.nodeId, workspaceId: item.workspaceId };
      else patch.folder = { nodeId: item.nodeId, path: item.path };
    }
  }
  if (!Object.keys(patch).length) return meta;
  await storage.appendLocalEvent({
    kind: 'metadataPatch',
    conversationId,
    eventId: createSecureDurableId('conversation-resources'),
    originNodeId: localPeerId,
    timestamp: Date.now(),
    patch,
  });
  const saved = await readConversationResources(storage, conversationId);
  const selected = resourceDefault(saved, item.type);
  if (
    (action === 'clear' && saved[item.type] !== null) ||
    (action === 'default' && (!selected || resourceKey(selected) !== key)) ||
    (action !== 'clear' && saved.resources?.some(entry => resourceKey(entry) === key) !== (action !== 'remove'))
  ) throw new Error('conversation_resources_changed');
  return saved;
}
