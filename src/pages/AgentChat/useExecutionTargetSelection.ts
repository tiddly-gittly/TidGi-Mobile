import type { RemoteAgentExecutionTarget } from 'memeloop/mobile';
import { useEffect } from 'react';
import { mobileExecutionTarget, type MobileRemoteExecutionAdapter } from './remoteExecutionAdapter';

export const LOCAL_EXECUTION_TARGET_ID = 'local';
export const REMOTE_EXECUTION_TARGET_PREFIX = 'peer:';

export function selectMobileExecutionTarget(
  adapter: MobileRemoteExecutionAdapter,
  conversationId: string,
  target: RemoteAgentExecutionTarget,
  setTargetId: (id: string) => void,
): void {
  adapter.switchTarget(conversationId, target);
  setTargetId(target.kind === 'remote' ? REMOTE_EXECUTION_TARGET_PREFIX + target.peerId : LOCAL_EXECUTION_TARGET_ID);
}

export function useExecutionTargetSelection(adapter: MobileRemoteExecutionAdapter, conversationId: string, targetId: string, setTargetId: (id: string) => void): void {
  useEffect(() => {
    const existing = adapter.getSnapshot(conversationId).target;
    const target = existing ?? mobileExecutionTarget(targetId);
    if (!existing) adapter.switchTarget(conversationId, target);
    setTargetId(target.kind === 'remote' ? REMOTE_EXECUTION_TARGET_PREFIX + target.peerId : LOCAL_EXECUTION_TARGET_ID);
  }, [adapter, conversationId, targetId, setTargetId]);
}
