import * as SecureStore from 'expo-secure-store';
import { createDeviceModelStreamHandler, type TrustedDeviceRecord } from 'memeloop/device-network';
import { resolveAgentModelRoute } from 'memeloop/mobile';
import { createLocalModelBindings, localModelAccounts } from '../AgentLoopService/localModelAccounts';
import { loadAISettings } from '../ExternalAPIService/config';

const keyFor = (peerId: string) => `device_model_share_${peerId}`;

/** Consent belongs to one local pairing, never to a cloud account or a later pairing. */
export function createMobileModelSharing(readTrust: (peerId: string) => TrustedDeviceRecord | undefined) {
  const blocked = new Set<string>();
  const pairing = (peerId: string) => {
    const record = readTrust(peerId);
    if (!record || record.trustMode !== 'local-pairing' || record.revokedAt !== undefined || record.locallyUnpaired) return undefined;
    return JSON.stringify([record.publicKeyMultibase, record.createdAt]);
  };
  const isSharedWith = async (peerId: string) => {
    const expected = pairing(peerId);
    if (!expected || blocked.has(peerId)) return false;
    const saved = await SecureStore.getItemAsync(keyFor(peerId));
    return !blocked.has(peerId) && expected === saved && pairing(peerId) === expected;
  };
  const handler = createDeviceModelStreamHandler({
    isSharedWith,
    listAccounts: async () => localModelAccounts(await loadAISettings()),
    resolveLocal: async selection => {
      const { registry } = await createLocalModelBindings(await loadAISettings());
      return resolveAgentModelRoute(registry, selection);
    },
  });
  const setSharedWith = async (peerId: string, enabled: boolean) => {
    if (!enabled) {
      blocked.add(peerId);
      handler.revoke(peerId);
      await SecureStore.deleteItemAsync(keyFor(peerId));
      return;
    }
    const expected = pairing(peerId);
    if (!expected) throw new Error('model_sharing_requires_local_trust');
    await SecureStore.setItemAsync(keyFor(peerId), expected);
    if (pairing(peerId) !== expected) throw new Error('model_sharing_requires_local_trust');
    blocked.delete(peerId);
  };
  return { handler, isSharedWith, setSharedWith };
}
