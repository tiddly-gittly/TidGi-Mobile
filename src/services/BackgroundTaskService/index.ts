import type { BackgroundTaskViewerClient } from '@memeloop/react-ui/native';
import * as SecureStore from 'expo-secure-store';
import type { AgentDeviceRpcClient, BackgroundTaskView } from 'memeloop/mobile';

import { createSecureDurableId } from '../SecureIdService';

const cacheKey = 'memeloop_background_task_previews_v1';
const maxCacheBytes = 128 * 1024;

interface Preview {
  localPeerId: string;
  ownerNodeId: string;
  conversationId: string;
  syncedAt: number;
  items: BackgroundTaskView[];
}

function isPreview(value: unknown): value is Preview {
  if (!value || typeof value !== 'object') return false;
  const preview = value as Partial<Preview>;
  return typeof preview.localPeerId === 'string' && typeof preview.ownerNodeId === 'string' &&
    typeof preview.conversationId === 'string' && Number.isFinite(preview.syncedAt) &&
    Array.isArray(preview.items) && preview.items.length <= 100 &&
    preview.items.every((candidate: unknown) => {
      if (!candidate || typeof candidate !== 'object') return false;
      const item = candidate as BackgroundTaskView;
      return item.conversationId === preview.conversationId && item.ownerNodeId === preview.ownerNodeId &&
        typeof item.taskId === 'string' && typeof item.label === 'string' && Number.isSafeInteger(item.revision) &&
        Number.isFinite(item.updatedAt) && ['agent', 'terminal', 'join'].includes(item.kind) &&
        ['active', 'registered', 'stopping', 'needsRepair', 'finished', 'cancelled'].includes(item.state) &&
        (item.issue === undefined || typeof item.issue === 'string') &&
        (item.childConversationId === undefined || typeof item.childConversationId === 'string');
    });
}

async function readPreviews(): Promise<Preview[]> {
  const data = await SecureStore.getItemAsync(cacheKey);
  if (!data || data.length > maxCacheBytes) return [];
  try {
    const previews: unknown = JSON.parse(data);
    return Array.isArray(previews) ? previews.filter(isPreview).slice(-8) : [];
  } catch {
    return [];
  }
}

/** The SDK only returns display-safe views. Never persist RPC envelopes, logs or cursors. */
export function createMobileBackgroundTaskClient(
  rpc: Pick<AgentDeviceRpcClient['backgroundTasks'], 'list' | 'cancel'>,
  localPeerId: string,
  ownerNodeId: string,
): BackgroundTaskViewerClient {
  if (!ownerNodeId || ownerNodeId === localPeerId) throw new Error('remote_execution_device_required');
  const matches = (preview: Preview, conversationId: string) =>
    preview.localPeerId === localPeerId && preview.ownerNodeId === ownerNodeId && preview.conversationId === conversationId;
  const belongs = (task: BackgroundTaskView, conversationId: string) => task.ownerNodeId === ownerNodeId && task.conversationId === conversationId;
  let live: BackgroundTaskView[] = [];
  let pending: { conversationId: string; taskId: string; expectedRevision: number; operationId: string } | undefined;

  async function remember(conversationId: string, page?: BackgroundTaskView[], receipt?: BackgroundTaskView) {
    try {
      const previews = await readPreviews();
      const previous = previews.find(entry => matches(entry, conversationId));
      const items = page ?? previous?.items.map(item => receipt && item.taskId === receipt.taskId ? receipt : item);
      if (!items) return;
      const recent = previews.filter(entry => !matches(entry, conversationId)).slice(-7);
      if (items.length) recent.push({ localPeerId, ownerNodeId, conversationId, items, syncedAt: page ? Date.now() : previous!.syncedAt });
      let serialized = JSON.stringify(recent);
      while (new TextEncoder().encode(serialized).byteLength > maxCacheBytes) {
        recent.shift();
        serialized = JSON.stringify(recent);
      }
      await SecureStore.setItemAsync(cacheKey, serialized);
    } catch {
      // A local cache failure must not turn a confirmed remote action into a retry.
    }
  }

  return {
    async readCachedTasks(conversationId) {
      const cached = (await readPreviews()).find(entry => matches(entry, conversationId));
      if (cached) return { items: cached.items, syncedAt: cached.syncedAt };
    },
    async listBackgroundTasks(conversationId, { cursor, limit }) {
      live = [];
      const page = await rpc.list({ conversationId, ownerNodeId, limit, ...(cursor ? { cursor } : {}) });
      if (page.items.some(item => !belongs(item, conversationId))) throw new Error('background_task_scope_mismatch');
      live = page.items;
      if (!cursor) await remember(conversationId, page.items);
      return page;
    },
    async cancelBackgroundTask(conversationId, taskId, expectedRevision) {
      const current = live.find(item => belongs(item, conversationId) && item.taskId === taskId);
      if (!current || current.revision !== expectedRevision) throw new Error('background_task_refresh_required');
      const beforeCancel = live;
      live = [];
      if (pending?.conversationId !== conversationId || pending.taskId !== taskId || pending.expectedRevision !== expectedRevision) {
        pending = { conversationId, taskId, expectedRevision, operationId: createSecureDurableId('background-cancel') };
      }
      const { task } = await rpc.cancel({ ...pending, ownerNodeId });
      if (!belongs(task, conversationId) || task.taskId !== taskId || task.revision < expectedRevision) {
        throw new Error('background_task_receipt_mismatch');
      }
      pending = undefined;
      live = beforeCancel.map(item => item.taskId === taskId ? task : item);
      await remember(conversationId, undefined, task);
      return task;
    },
  };
}
