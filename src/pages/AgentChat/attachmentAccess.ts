import { Directory, File, Paths } from 'expo-file-system';
import { copyAsync } from 'expo-file-system/legacy';
import { shareAsync } from 'expo-sharing';
import { type DeviceNetworkService, ensureLocalAttachment } from 'memeloop/device-network/portable';
import type { AgentDeviceRpcClient, AttachmentReference, Device } from 'memeloop/mobile';

import type { MobileAgentStorage } from '../../services/AgentStorageService';
import { attachmentCacheBytes, DEFAULT_ATTACHMENT_CACHE_MIB } from '../../services/AgentStorageService/attachmentCachePolicy';
import type { RecoverAttachment } from './attachmentAdapter';

function unavailableSource(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /^(?:no_available_device_route|route_dial_timeout|artifact_stream_(?:failed|truncated|timeout|denied))$/u.test(error.message) ||
    ['DialError', 'NoValidAddressesError', 'ConnectionFailedError', 'TimeoutError'].includes(error.name);
}

export function mobileAttachmentRecovery(
  storage: MobileAgentStorage,
  localPeerId: string,
  remoteClient: (peerId: string) => Pick<AgentDeviceRpcClient, 'getAttachmentChunk'>,
  listDevices: () => Promise<readonly Device[]>,
  network?: Pick<DeviceNetworkService, 'openStream'>,
  cacheLimit: () => number = () => attachmentCacheBytes(DEFAULT_ATTACHMENT_CACHE_MIB),
): RecoverAttachment {
  return async ({ identity, signal }, reference) => {
    signal.throwIfAborted();
    const { conversationId, originNodeId } = identity;
    const meta = await storage.getConversationMeta(conversationId, { signal });
    signal.throwIfAborted();
    if (!meta?.isUserInitiated || (meta.lifecycle && meta.lifecycle.state !== 'active')) throw new Error('mobile_attachment_conversation_unavailable');
    if (await storage.getAttachment(reference.contentHash, { signal })) return;
    async function* sources() {
      const paired = new Map(
        (await listDevices())
          .filter(device => device.trusted && device.trustMode === 'local-pairing' && device.peerId !== localPeerId)
          .map(device => [device.peerId, device]),
      );
      signal.throwIfAborted();
      // Origin and executor are ordering hints, never proof of pairing.
      for (const peerId of [originNodeId, meta?.executionPeerId]) {
        if (peerId && paired.delete(peerId)) yield peerId;
      }
      for (const device of paired.values()) {
        if (device.reachability.state === 'online' || device.reachability.state === 'nearby') yield device.peerId;
      }
    }
    await storage.attachmentCache.download(reference, cacheLimit(), signal, async downloadSignal => {
      const peers = sources();
      let current: ReturnType<typeof remoteClient> | undefined;
      const nextPeer = async () => {
        downloadSignal.throwIfAborted();
        const next = await peers.next();
        downloadSignal.throwIfAborted();
        if (next.done) throw new Error('mobile_attachment_source_unavailable');
        if (!await storage.conversationReferencesAttachment(conversationId, reference.contentHash, { messageId: identity.messageId, signal: downloadSignal })) {
          throw new Error('mobile_attachment_hydration_not_owned');
        }
        downloadSignal.throwIfAborted();
        current = remoteClient(next.value);
        return next.value;
      };
      // The SDK negotiates binary vs. legacy RPC. A legacy range retry retains its cursor.
      const client: Pick<AgentDeviceRpcClient, 'getAttachmentChunk'> = {
        async getAttachmentChunk(request, options) {
          for (;;) {
            downloadSignal.throwIfAborted();
            if (!current) await nextPeer();
            try {
              const chunk = await current!.getAttachmentChunk(request, options);
              if (chunk.found) return chunk;
            } catch {
              downloadSignal.throwIfAborted();
            }
            current = undefined;
          }
        },
      };
      for (;;) {
        const stream = network ? { network, peerId: await nextPeer() } : undefined;
        try {
          await ensureLocalAttachment({ storage, client, conversationId, reference, signal: downloadSignal, stream });
          return;
        } catch (error) {
          downloadSignal.throwIfAborted();
          if (!stream || !unavailableSource(error)) throw error;
        }
      }
    });
  };
}

/** Preserve the filename for the native share/save sheet without rendering active content in the chat. */
export async function presentMobileAttachment(uri: string, reference: AttachmentReference, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const { contentHash, filename, mimeType, size } = reference;
  if (!/^sha256:[a-f0-9]{64}$/u.test(contentHash) || !uri.startsWith('file://')) throw new Error('mobile_attachment_invalid_object');
  const name = filename.replace(/[^\p{L}\p{N}._ ()-]/gu, '_').replace(/^\.+/u, '_');
  if (!name.trim() || new TextEncoder().encode(name).length > 255) throw new Error('mobile_attachment_invalid_filename');
  const directory = new Directory(Paths.cache, 'memeloop-exports', contentHash.slice(7));
  directory.create({ idempotent: true, intermediates: true });
  const file = new File(directory, name);
  if (!file.exists || file.size !== size) {
    await copyAsync({ from: uri, to: file.uri });
    if (!file.exists || file.size !== size) throw new Error('mobile_attachment_export_incomplete');
  }
  signal.throwIfAborted();
  await shareAsync(file.uri, { dialogTitle: name, mimeType });
}
