import type { AgentDeviceRpcClient } from 'memeloop/mobile';
import { useEffect, useState } from 'react';

import { deviceNetworkService } from '../../services/DeviceNetworkService';

/** Remote revisions trigger sync; the local durable observer continues to drive the chat UI. */
export function useRemoteConversationSync(
  client: Pick<AgentDeviceRpcClient, 'getConversationTimelinePage' | 'getDefinitions'> | undefined,
  conversationId: string,
  peerId: string | undefined,
  definitionId?: string,
): { recovery: number; name?: string } {
  const [recovery, setRecovery] = useState(0);
  const [profile, setProfile] = useState<{ client: typeof client; definitionId: string; name: string }>();
  useEffect(() => {
    if (!client || !definitionId) return;
    const controller = new AbortController();
    void client.getDefinitions({}, { signal: controller.signal }).then(({ definitions }) => {
      const definition = definitions.find(item => item.id === definitionId);
      if (definition && !controller.signal.aborted) setProfile({ client, definitionId, name: definition.name });
    }).catch(() => {
      // The local title remains usable until the host reconnects.
    });
    return () => {
      controller.abort();
    };
  }, [client, definitionId, recovery]);
  useEffect(() => {
    if (!client || !peerId) return;
    const controller = new AbortController();
    let revision: string | undefined;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      try {
        const head = await client.getConversationTimelinePage({
          conversationId,
          limit: 1,
          maxBytes: 64 * 1024,
        }, { signal: controller.signal });
        controller.signal.throwIfAborted();
        if (head.reset) throw new Error('unexpected_conversation_timeline_head_reset');
        if (head.revision !== revision) {
          await deviceNetworkService.syncWithDevice(peerId, { conversationIds: [conversationId], signal: controller.signal });
          controller.signal.throwIfAborted();
          revision = head.revision;
        }
        if (failures > 0) setRecovery(value => value + 1);
        failures = 0;
      } catch {
        if (!controller.signal.aborted) failures = Math.min(failures + 1, 5);
      } finally {
        if (!controller.signal.aborted) {
          timer = setTimeout(() => {
            void refresh();
          }, 1_500 * 2 ** failures);
        }
      }
    };
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [client, conversationId, peerId]);
  return { recovery, name: profile && profile.client === client && profile.definitionId === definitionId ? profile.name : undefined };
}
