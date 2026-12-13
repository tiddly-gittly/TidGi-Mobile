import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex } from '@noble/hashes/utils';
import type { ConversationMeta } from 'memeloop';
import type { AgentAttachmentInput, AttachmentReference, ConversationEventDraft } from 'memeloop/mobile';
import { createSecureDurableId } from '../../services/SecureIdService';
export interface ParticipantAvatarStorage {
  getConversationMeta(id: string): Promise<ConversationMeta | null>;
  getVerifiedAttachmentFileUri(hash: string, options?: { signal?: AbortSignal }): Promise<{ reference: AttachmentReference; uri: string } | null>;
  stageAttachmentChunk(reference: AttachmentReference, offset: number, bytes: Uint8Array, options?: { signal?: AbortSignal }): Promise<number>;
  commitStagedAttachment(hash: string, options?: { signal?: AbortSignal }): Promise<void>;
  appendLocalEvent(event: ConversationEventDraft): Promise<unknown>;
}
export async function readParticipantAvatar(storage: ParticipantAvatarStorage, metadata: ConversationMeta, signal?: AbortSignal): Promise<string | undefined> {
  const reference = metadata.avatar;
  if (!reference || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(reference.mimeType) || reference.size > 16 * 1024 * 1024) return undefined;
  const local = await storage.getVerifiedAttachmentFileUri(reference.contentHash, { signal });
  signal?.throwIfAborted();
  return local && local.reference.size === reference.size && local.reference.mimeType === reference.mimeType ? local.uri : undefined;
}
export async function storeParticipantAvatar(
  storage: ParticipantAvatarStorage,
  conversationId: string,
  originNodeId: string,
  attachment: AgentAttachmentInput,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  if (!await storage.getConversationMeta(conversationId)) throw new Error('mobile_conversation_not_found');
  if (
    attachment.kind !== 'source' || attachment.totalBytes < 1 || attachment.totalBytes > 16 * 1024 * 1024 ||
    !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(attachment.mimeType)
  ) throw new Error('mobile_avatar_invalid');
  const bytes = new Uint8Array(attachment.totalBytes);
  let offset = 0;
  while (offset < bytes.length) {
    const chunk = await attachment.readChunk(offset, Math.min(256 * 1024, bytes.length - offset), { signal });
    signal.throwIfAborted();
    if (!chunk || !chunk.length || chunk.length > bytes.length - offset) throw new Error('mobile_avatar_read_failed');
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  const reference: AttachmentReference = { contentHash: 'sha256:' + bytesToHex(sha256(bytes)), filename: attachment.filename, mimeType: attachment.mimeType, size: bytes.length };
  for (let position = 0; position < bytes.length; position += 256 * 1024) {
    signal.throwIfAborted();
    await storage.stageAttachmentChunk(reference, position, bytes.subarray(position, Math.min(position + 256 * 1024, bytes.length)), { signal });
  }
  await storage.commitStagedAttachment(reference.contentHash, { signal });
  signal.throwIfAborted();
  await storage.appendLocalEvent({
    kind: 'metadataPatch',
    eventId: createSecureDurableId('avatar'),
    conversationId,
    originNodeId,
    timestamp: Date.now(),
    patch: { avatar: reference },
  });
}
