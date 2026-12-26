import type { AgentDeviceRpcClient, RemoteAgentExecutionTarget } from 'memeloop/mobile';
import type { MobileAgentStorage } from '../../services/AgentStorageService';
import { persistMobileExecutionTarget } from './useExecutionTargetSelection';

interface ExecutionHost {
  backgroundTasks: Pick<AgentDeviceRpcClient['backgroundTasks'], 'list' | 'move'>;
  scheduledTasks: Pick<AgentDeviceRpcClient['scheduledTasks'], 'list'>;
  getConversationMeta: AgentDeviceRpcClient['getConversationMeta'];
}

interface ChangeOptions {
  conversationId: string;
  localPeerId: string;
  current: RemoteAgentExecutionTarget;
  target: RemoteAgentExecutionTarget;
  storage: Pick<MobileAgentStorage, 'getConversationMeta' | 'appendLocalEvent'>;
  remoteClient: (peerId: string) => ExecutionHost;
  syncConversation: (peerId: string, conversationId: string) => Promise<void>;
  createId: (namespace: string) => string;
}

class ExecutionChangeError extends Error {
  constructor(readonly reason: 'phone' | 'incomplete') {
    super('mobile_execution_change_' + reason);
  }
}

/** Shared chat normalizes errors to plain Error instances before presentation. */
export function executionChangeMessageKey(value: unknown) {
  if (!(value instanceof Error)) return;
  if (value.message === 'mobile_execution_change_phone') return 'AgentChat.ForegroundOnly';
  if (value.message === 'mobile_execution_change_incomplete') return 'AgentChat.ExecutionChangeIncomplete';
}

/** A phone can run foreground turns, but cannot accept a background manifest. */
async function requireIdleSource(source: ExecutionHost, ownerNodeId: string, conversationId: string) {
  // An ended delegation can itself own unfinished work. Visit each child once,
  // and fail closed instead of following an unbounded graph of remote cursors.
  const conversations = new Set([conversationId]);
  let remainingPages = 64;
  for (const id of conversations) {
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      if (remainingPages-- <= 0) throw new ExecutionChangeError('incomplete');
      const page = await source.backgroundTasks.list({ conversationId: id, ownerNodeId, limit: 100, ...(cursor ? { cursor } : {}) });
      for (const task of page.items) {
        if (task.delivery === 'pending' || (task.state !== 'finished' && task.state !== 'cancelled')) throw new ExecutionChangeError('phone');
        if (task.kind === 'agent' && task.childConversationId) conversations.add(task.childConversationId);
      }
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw new ExecutionChangeError('incomplete');
      if (cursor) seen.add(cursor);
    } while (cursor);
    const schedules = await source.scheduledTasks.list({
      agentInstanceId: id,
      executionNodeId: ownerNodeId,
      states: ['active', 'paused'],
      limit: 1,
      maxBytes: 256 * 1024,
    });
    if (schedules.items.length || schedules.hasMoreAfter) throw new ExecutionChangeError('phone');
  }
}

const switching = new Set<string>();

/** Only the explicit picker calls this. Viewing or restoring a conversation never transfers execution. */
export async function changeMobileExecutionTarget(options: ChangeOptions): Promise<boolean> {
  const { conversationId, localPeerId, current, target, storage, remoteClient, syncConversation, createId } = options;
  const fromNodeId = current.kind === 'remote' ? current.peerId : localPeerId;
  const toNodeId = target.kind === 'remote' ? target.peerId : localPeerId;
  if (fromNodeId === toNodeId) return false;
  if (switching.has(conversationId)) throw new ExecutionChangeError('incomplete');
  switching.add(conversationId);
  try {
    const before = await storage.getConversationMeta(conversationId);
    if (!before || (before.lifecycle?.state ?? 'active') !== 'active' || (before.executionPeerId ?? localPeerId) !== fromNodeId) {
      throw new ExecutionChangeError('incomplete');
    }
    if (toNodeId !== localPeerId) {
      await syncConversation(toNodeId, conversationId);
      const { meta } = await remoteClient(toNodeId).getConversationMeta({ conversationId });
      if (
        !meta || meta.conversationId !== conversationId || meta.definitionId !== before.definitionId ||
        (meta.lifecycle?.state ?? 'active') !== 'active' || meta.executionPeerId !== before.executionPeerId
      ) throw new ExecutionChangeError('incomplete');
    }
    if (fromNodeId !== localPeerId) {
      const source = remoteClient(fromNodeId);
      if (toNodeId === localPeerId) {
        await requireIdleSource(source, fromNodeId, conversationId);
      } else {
        // A list snapshot cannot prove the absence of schedules, descendants or in-flight work.
        await source.backgroundTasks.move({ conversationId, transferId: createId('mobile-execution-transfer'), fromNodeId, toNodeId });
      }
    }
    const latest = await storage.getConversationMeta(conversationId);
    if (!latest || (latest.lifecycle?.state ?? 'active') !== 'active' || latest.definitionId !== before.definitionId) {
      throw new ExecutionChangeError('incomplete');
    }
    // A sync may already have projected the successful transfer's metadata event.
    if (latest.executionPeerId === toNodeId) return true;
    if (latest.executionPeerId !== before.executionPeerId) throw new ExecutionChangeError('incomplete');
    await persistMobileExecutionTarget(storage, conversationId, localPeerId, target, createId('mobile-execution-host'));
    return true;
  } catch (error) {
    throw error instanceof ExecutionChangeError ? error : new ExecutionChangeError('incomplete');
  } finally {
    switching.delete(conversationId);
  }
}
