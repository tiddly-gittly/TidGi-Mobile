import {
  isSafeRasterImageMimeType,
  type MemeLoopAttachmentOpener,
  type MemeLoopAttachmentSelectionContext,
  type MemeLoopMessageHydrationIdentity,
  type MemeLoopVisibleAttachmentLoader,
  type NativeMemeLoopFileAttachment,
  type NativeMemeLoopSendMessageInput,
} from '@memeloop/react-ui/native';
import { type DocumentPickerAsset, getDocumentAsync } from 'expo-document-picker';
import { File, Paths } from 'expo-file-system';
import { type AgentAttachmentInput, ATTACHMENT_UPLOAD_LIMITS, type AttachmentReference, type ConversationEvent } from 'memeloop/mobile';

export const MOBILE_COMPOSER_ATTACHMENT_MAX_BYTES = 32 * 1024 * 1024;
const MOBILE_ATTACHMENT_FILENAME_MAX_BYTES = 1_024;
const PICKER_URI_FORBIDDEN_ENCODING = /%(?:2e|2f|5c)/iu;

interface MobileAttachmentReadStore {
  conversationReferencesAttachment(
    conversationId: string,
    contentHash: string,
    options?: { messageId?: string; signal?: AbortSignal },
  ): Promise<boolean>;
  getConversationEventById(
    conversationId: string,
    eventId: string,
    options?: { signal?: AbortSignal },
  ): Promise<ConversationEvent | undefined>;
  getVerifiedAttachmentFileUri(
    contentHash: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ reference: AttachmentReference; uri: string } | null>;
}

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

function isCacheFileUri(uri: string): boolean {
  const cachePrefix = Paths.cache.uri.endsWith('/') ? Paths.cache.uri : `${Paths.cache.uri}/`;
  return uri.startsWith(cachePrefix) && !uri.includes('?') && !uri.includes('#') &&
    !PICKER_URI_FORBIDDEN_ENCODING.test(uri) && !hasControlCharacters(uri) && !/\s/u.test(uri);
}

function assertFilename(filename: string): string {
  const canonical = filename.trim();
  if (
    canonical.length === 0 || utf8Length(canonical) > MOBILE_ATTACHMENT_FILENAME_MAX_BYTES ||
    hasControlCharacters(canonical) || /[/\\]/u.test(canonical)
  ) throw new Error('mobile_attachment_picker_invalid_filename');
  return canonical;
}

function assertPickedAttachment(value: NativeMemeLoopFileAttachment): File {
  if (!isCacheFileUri(value.uri)) throw new Error('mobile_attachment_picker_unsafe_uri');
  assertFilename(value.filename);
  if (!isSafeRasterImageMimeType(value.type)) throw new Error('mobile_attachment_picker_unsafe_mime');
  if (!Number.isSafeInteger(value.size) || value.size < 1 || value.size > MOBILE_COMPOSER_ATTACHMENT_MAX_BYTES) {
    throw new Error('mobile_attachment_picker_invalid_size');
  }
  const file = new File(value.uri);
  if (!file.exists || file.size !== value.size || !isCacheFileUri(file.uri)) {
    throw new Error('mobile_attachment_picker_file_changed');
  }
  return file;
}

function attachmentFromPickerAsset(asset: DocumentPickerAsset): NativeMemeLoopFileAttachment {
  try {
    const mimeType = asset.mimeType;
    if (!isSafeRasterImageMimeType(mimeType)) throw new Error('mobile_attachment_picker_unsafe_mime');
    const file = new File(asset.uri);
    if (!file.exists || !Number.isSafeInteger(file.size) || file.size < 1) {
      throw new Error('mobile_attachment_picker_file_missing');
    }
    if (asset.size !== undefined && asset.size !== file.size) throw new Error('mobile_attachment_picker_size_mismatch');
    const result = Object.freeze({
      filename: assertFilename(asset.name),
      size: file.size,
      type: mimeType,
      uri: file.uri,
    });
    assertPickedAttachment(result);
    return result;
  } catch (error) {
    deletePickerCacheUri(asset.uri);
    throw error;
  }
}

function deletePickerCacheUri(uri: string): void {
  if (!isCacheFileUri(uri)) return;
  const file = new File(uri);
  if (file.exists) file.delete();
}

export async function pickMobileAttachment(
  context: MemeLoopAttachmentSelectionContext,
): Promise<NativeMemeLoopFileAttachment | undefined> {
  context.signal.throwIfAborted();
  const result = await getDocumentAsync({
    base64: false,
    copyToCacheDirectory: true,
    multiple: false,
    type: 'image/*',
  });
  if (result.canceled) {
    context.signal.throwIfAborted();
    return undefined;
  }
  if (result.assets.length !== 1 || !result.assets[0]) throw new Error('mobile_attachment_picker_invalid_result');
  const attachment = attachmentFromPickerAsset(result.assets[0]);
  try {
    context.signal.throwIfAborted();
    return attachment;
  } catch (error) {
    deletePickerCacheUri(attachment.uri);
    throw error;
  }
}

export function releaseMobilePickedAttachment(attachment: NativeMemeLoopFileAttachment): Promise<void> {
  if (!isCacheFileUri(attachment.uri)) return Promise.reject(new Error('mobile_attachment_picker_unsafe_release_uri'));
  deletePickerCacheUri(attachment.uri);
  return Promise.resolve();
}

function createAttachmentSource(fileDescriptor: NativeMemeLoopFileAttachment): AgentAttachmentInput {
  assertPickedAttachment(fileDescriptor);
  return Object.freeze({
    filename: fileDescriptor.filename,
    kind: 'source' as const,
    mimeType: fileDescriptor.type,
    totalBytes: fileDescriptor.size,
    readChunk: (offset: number, maxBytes: number, options: { signal?: AbortSignal } = {}) => {
      return Promise.resolve().then(() => {
        options.signal?.throwIfAborted();
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > fileDescriptor.size) {
          throw new Error('mobile_attachment_picker_invalid_offset');
        }
        if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > ATTACHMENT_UPLOAD_LIMITS.chunkBytes) {
          throw new Error('mobile_attachment_picker_invalid_range');
        }
        if (offset === fileDescriptor.size) return new Uint8Array();
        const file = assertPickedAttachment(fileDescriptor);
        const handle = file.open();
        try {
          handle.offset = offset;
          const bytes = Uint8Array.from(handle.readBytes(Math.min(maxBytes, fileDescriptor.size - offset)));
          if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) throw new Error('mobile_attachment_picker_invalid_read');
          options.signal?.throwIfAborted();
          return bytes;
        } finally {
          handle.close();
        }
      });
    },
  });
}

export function prepareMobileSendMessage(
  input: NativeMemeLoopSendMessageInput,
  context: MemeLoopAttachmentSelectionContext,
): { text: string; attachment?: AgentAttachmentInput; sendMode?: string; wikiTiddlers?: NativeMemeLoopSendMessageInput['wikiTiddlers'] } {
  context.signal.throwIfAborted();
  const attachment = input.file ? createAttachmentSource(input.file) : undefined;
  context.signal.throwIfAborted();
  return {
    text: input.text,
    ...(input.sendMode === undefined ? {} : { sendMode: input.sendMode }),
    ...(attachment ? { attachment } : {}),
    ...(input.wikiTiddlers ? { wikiTiddlers: input.wikiTiddlers } : {}),
  };
}

function sameReference(left: AttachmentReference, right: AttachmentReference): boolean {
  return left.contentHash === right.contentHash && left.filename === right.filename &&
    left.mimeType === right.mimeType && left.size === right.size;
}

type AttachmentRequest = { identity: MemeLoopMessageHydrationIdentity; signal: AbortSignal };
export type RecoverAttachment = (request: AttachmentRequest, reference: AttachmentReference) => Promise<void>;

async function durableReferences(storage: MobileAttachmentReadStore, { identity, signal }: AttachmentRequest) {
  signal.throwIfAborted();
  const event = await storage.getConversationEventById(identity.conversationId, identity.messageId, { signal });
  signal.throwIfAborted();
  if (
    event?.kind !== 'message' || event.eventId !== identity.messageId ||
    event.conversationId !== identity.conversationId || event.message.messageId !== identity.messageId ||
    event.message.turnId !== identity.turnId || event.originNodeId !== identity.originNodeId ||
    event.originSequence !== identity.originSequence || event.timestamp !== identity.timestamp ||
    event.lamportClock !== identity.lamportClock
  ) throw new Error('mobile_attachment_hydration_message_identity_mismatch');
  const references = new Map<string, AttachmentReference>();
  for (const reference of event.message.attachments ?? []) references.set(reference.contentHash, reference);
  for (const part of event.message.parts) {
    if (part.type === 'attachment') references.set(part.attachment.contentHash, part.attachment);
  }
  return references;
}

async function assertOwned(storage: MobileAttachmentReadStore, { identity, signal }: AttachmentRequest, reference: AttachmentReference) {
  signal.throwIfAborted();
  if (!await storage.conversationReferencesAttachment(identity.conversationId, reference.contentHash, { messageId: identity.messageId, signal })) {
    throw new Error('mobile_attachment_hydration_not_owned');
  }
  signal.throwIfAborted();
}

async function verifiedUri(storage: MobileAttachmentReadStore, request: AttachmentRequest, reference: AttachmentReference, recover?: RecoverAttachment) {
  const { signal } = request;
  let local = await storage.getVerifiedAttachmentFileUri(reference.contentHash, { signal });
  signal.throwIfAborted();
  if (!local && recover) {
    await recover(request, reference);
    signal.throwIfAborted();
    local = await storage.getVerifiedAttachmentFileUri(reference.contentHash, { signal });
  }
  if (!local) return;
  if (!sameReference(local.reference, reference)) throw new Error('mobile_attachment_hydration_reference_mismatch');
  // A tombstone can arrive during a download or a long local hash verification.
  await assertOwned(storage, request, reference);
  return local.uri;
}

export function createMobileAttachmentOpener(
  storage: MobileAttachmentReadStore,
  recover: RecoverAttachment,
  present: (uri: string, reference: AttachmentReference, signal: AbortSignal) => Promise<void>,
): MemeLoopAttachmentOpener {
  return async request => {
    const references = await durableReferences(storage, request);
    const reference = references.get(request.reference.contentHash);
    if (!reference || !sameReference(reference, request.reference)) throw new Error('mobile_attachment_hydration_reference_mismatch');
    await assertOwned(storage, request, reference);
    const uri = await verifiedUri(storage, request, reference, recover);
    if (!uri) throw new Error('mobile_attachment_file_missing');
    request.signal.throwIfAborted();
    await present(uri, reference, request.signal);
  };
}

/** Visible-only Native hydration; no full DB snapshot or byte/base64 URI enters React state. */
export function createMobileVisibleAttachmentLoader(
  storage: MobileAttachmentReadStore,
  recover?: RecoverAttachment,
): MemeLoopVisibleAttachmentLoader {
  // Offline previews remain retryable via the explicit open action. Never suppress cancellation.
  const recoverPreview: RecoverAttachment | undefined = recover && (async (request, reference) => {
    try {
      await recover(request, reference);
    } catch {
      request.signal.throwIfAborted();
    }
  });
  return async request => {
    request.signal.throwIfAborted();
    const { identity, message } = request;
    if (
      message.conversationId !== identity.conversationId || message.messageId !== identity.messageId || message.turnId !== identity.turnId ||
      message.originNodeId !== identity.originNodeId || message.originSequence !== identity.originSequence ||
      message.timestamp !== identity.timestamp || message.lamportClock !== identity.lamportClock
    ) throw new Error('mobile_attachment_hydration_message_identity_mismatch');
    const references = await durableReferences(storage, request);
    const selectedReferences = request.referencesOmitted ? references.values() : request.references;
    const files: AttachmentReference[] = [];
    const attachments: Array<{
      reference: AttachmentReference;
      source: { kind: 'uri'; uri: string };
    }> = [];
    let totalBytes = 0;
    const seen = new Set<string>();
    for (const selected of selectedReferences) {
      request.signal.throwIfAborted();
      if (seen.size >= request.maxCount) break;
      const reference = references.get(selected.contentHash);
      if (!reference || !sameReference(reference, selected)) throw new Error('mobile_attachment_hydration_reference_mismatch');
      if (seen.has(reference.contentHash)) continue;
      seen.add(reference.contentHash);
      await assertOwned(storage, request, reference);
      if (reference.size > 0 && isSafeRasterImageMimeType(reference.mimeType) && totalBytes + reference.size <= request.maxBytes) {
        totalBytes += reference.size;
        const uri = await verifiedUri(storage, request, reference, recoverPreview);
        if (uri) {
          attachments.push({ reference: Object.freeze({ ...reference }), source: { kind: 'uri', uri } });
          continue;
        }
      } else if (recoverPreview) {
        // File downloads use the disk quota, not the inline image rendering budget.
        await recoverPreview(request, reference);
        await assertOwned(storage, request, reference);
      }
      files.push(Object.freeze({ ...reference }));
    }
    request.signal.throwIfAborted();
    return seen.size === 0
      ? null
      : {
        attachments: Object.freeze(attachments),
        ...(files.length && { files: Object.freeze(files) }),
        identity: request.identity,
        revision: request.revision,
      };
  };
}
