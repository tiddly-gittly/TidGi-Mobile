import type { AgentDeviceRpcClient, WorkflowSendMode } from 'memeloop/mobile';
import { useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { readMobileWorkflow } from '../../services/AgentLoopService/workflows';
import { mobileAgentStorage } from '../../services/AgentStorageService';
import { useConfigStore } from '../../store/config';

/** Read the selected execution host; legacy hosts alone retain the previous Goal action. */
interface WorkflowAvailability {
  goal: boolean;
  sendModes?: readonly WorkflowSendMode[];
  defaultSendMode?: string;
}
export function useWorkflowAvailability(input: {
  conversationId: string;
  definitionId?: string;
  remoteClient?: Pick<AgentDeviceRpcClient, 'getConversationWorkflowCapabilities'>;
  focused: boolean;
  refreshKey: boolean;
  remoteRecovery?: number;
}): WorkflowAvailability {
  const { conversationId, definitionId, remoteClient, focused, refreshKey, remoteRecovery } = input;
  const preferences = useConfigStore(state => state.workflowSettings);
  const [result, setResult] = useState<{ conversationId: string; definitionId?: string; remoteClient: typeof remoteClient; capabilities: WorkflowAvailability }>();
  const refreshReference = useRef<(() => Promise<void>) | undefined>(undefined);
  useEffect(() => {
    if (!focused || !conversationId) {
      setResult(undefined);
      return;
    }
    let disposed = false;
    let refreshing = false;
    let refreshPending = false;
    const refresh = async () => {
      if (refreshing) {
        refreshPending = true;
        return;
      }
      refreshing = true;
      try {
        const capabilities = remoteClient
          ? await remoteClient.getConversationWorkflowCapabilities({ conversationId }) ?? { goal: true }
          : await readMobileWorkflow(mobileAgentStorage, conversationId, preferences);
        if (!disposed && !refreshPending) setResult({ conversationId, definitionId, remoteClient, capabilities });
      } catch {
        // Unavailable/admission-denied workflows cannot advertise a Goal action.
        if (!disposed && !refreshPending) setResult(undefined);
      } finally {
        refreshing = false;
        if (refreshPending && !disposed) {
          refreshPending = false;
          void refresh();
        }
      }
    };
    refreshReference.current = refresh;
    const unsubscribe = mobileAgentStorage.observeConversation(conversationId, update => {
      if (update.kind === 'invalidated' && update.reason !== 'append') void refresh();
    });
    let previousAppState = AppState.currentState;
    const appStateSubscription = AppState.addEventListener('change', state => {
      if (state === 'active' && previousAppState !== 'active') void refresh();
      previousAppState = state;
    });
    void refresh();
    return () => {
      disposed = true;
      refreshReference.current = undefined;
      unsubscribe();
      appStateSubscription.remove();
    };
  }, [conversationId, definitionId, remoteClient, focused, preferences, remoteRecovery]);
  useEffect(() => {
    if (refreshKey) void refreshReference.current?.();
  }, [refreshKey]);
  return focused && result?.conversationId === conversationId && result.definitionId === definitionId && result.remoteClient === remoteClient
    ? result.capabilities
    : { goal: false };
}
