import type { Device, RemoteAgentExecutionTarget } from 'memeloop/mobile';
import { useEffect } from 'react';
import type { MobileAgentStorage } from '../../services/AgentStorageService';
import { mobileExecutionTarget, type MobileRemoteExecutionAdapter } from './remoteExecutionAdapter';
import { useMobileExecutionSnapshot } from './useMobileExecutionSnapshot';

export const LOCAL_EXECUTION_TARGET_ID = 'local';
export const REMOTE_EXECUTION_TARGET_PREFIX = 'peer:';

/** A synced conversation can name a host the phone has only discovered through another peer. */
export function executionHosts(devices: readonly Device[], localPeerId: string, targetId: string) {
  const selected = devices.find(device => REMOTE_EXECUTION_TARGET_PREFIX + device.peerId === targetId);
  const available = devices.filter(device =>
    device.peerId !== localPeerId && device.trusted &&
    (device.capabilities.agentLoop || device.platform === 'desktop' || device.platform === 'cli')
  );
  return {
    available,
    selected,
    showSavedHost: targetId.startsWith(REMOTE_EXECUTION_TARGET_PREFIX) && (!selected || !available.includes(selected)),
  };
}

export function restoredExecutionTargetId(localPeerId: string, executionPeerId?: string): string {
  return executionPeerId && executionPeerId !== localPeerId ? REMOTE_EXECUTION_TARGET_PREFIX + executionPeerId : LOCAL_EXECUTION_TARGET_ID;
}

export async function persistMobileExecutionTarget(
  storage: Pick<MobileAgentStorage, 'appendLocalEvent'>,
  conversationId: string,
  localPeerId: string,
  target: RemoteAgentExecutionTarget,
  eventId: string,
) {
  await storage.appendLocalEvent({
    conversationId,
    eventId,
    kind: 'metadataPatch',
    originNodeId: localPeerId,
    patch: { executionPeerId: target.kind === 'remote' ? target.peerId : localPeerId },
    timestamp: Date.now(),
  });
}

export function selectMobileExecutionTarget(
  adapter: MobileRemoteExecutionAdapter,
  conversationId: string,
  target: RemoteAgentExecutionTarget,
  setTargetId: (id: string) => void,
): void {
  adapter.switchTarget(conversationId, target);
  setTargetId(target.kind === 'remote' ? REMOTE_EXECUTION_TARGET_PREFIX + target.peerId : LOCAL_EXECUTION_TARGET_ID);
}

export function useExecutionTargetSelection(
  adapter: MobileRemoteExecutionAdapter,
  conversationId: string,
  targetId: string,
  setTargetId: (id: string) => void,
  persistedId?: string,
): void {
  const { status } = useMobileExecutionSnapshot(adapter, conversationId);
  const active = status === 'running' || status === 'queued' || status === 'cancelling';
  useEffect(() => {
    const { target: existing } = adapter.getSnapshot(conversationId);
    const target = persistedId && !active ? mobileExecutionTarget(persistedId) : existing ?? mobileExecutionTarget(targetId);
    if (!existing || (persistedId && !active)) adapter.switchTarget(conversationId, target);
    setTargetId(target.kind === 'remote' ? REMOTE_EXECUTION_TARGET_PREFIX + target.peerId : LOCAL_EXECUTION_TARGET_ID);
  }, [adapter, conversationId, targetId, setTargetId, persistedId, active]);
}
