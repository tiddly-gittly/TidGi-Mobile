jest.mock('expo-secure-store', () => ({ getItemAsync: jest.fn(), setItemAsync: jest.fn() }));
jest.mock('expo-crypto', () => ({ randomUUID: jest.fn() }));

import { randomUUID } from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import type { BackgroundTaskView } from 'memeloop/mobile';
import { createMobileBackgroundTaskClient } from '..';

const task: BackgroundTaskView = {
  conversationId: 'chat',
  ownerNodeId: 'desktop',
  taskId: 'command',
  revision: 7,
  kind: 'terminal',
  label: 'Check build',
  state: 'active',
  updatedAt: 123,
};
const page = { limit: 20 };
const rpc = { list: jest.fn(), cancel: jest.fn() };
let stored: string | null;

beforeEach(() => {
  jest.resetAllMocks();
  stored = null;
  jest.mocked(SecureStore.getItemAsync).mockImplementation(() => Promise.resolve(stored));
  jest.mocked(SecureStore.setItemAsync).mockImplementation((_, data) => {
    stored = data;
    return Promise.resolve();
  });
  jest.mocked(randomUUID).mockReturnValue('00000000-0000-4000-8000-000000000001');
  rpc.list.mockResolvedValue({ items: [task], nextCursor: 'opaque-cursor' });
  rpc.cancel.mockResolvedValue({ task: { ...task, revision: 8, state: 'stopping' } });
});

describe('remote background tasks', () => {
  it('ignores invalid local previews without blocking the next live request', async () => {
    const client = createMobileBackgroundTaskClient(rpc, 'phone', 'desktop');
    stored = '{broken';
    await expect(client.readCachedTasks?.('chat')).resolves.toBeUndefined();
    stored = JSON.stringify([{ localPeerId: 'phone', ownerNodeId: 'desktop', conversationId: 'chat', syncedAt: 1, items: [{ ...task, label: {} }] }]);
    await expect(client.readCachedTasks?.('chat')).resolves.toBeUndefined();
    await client.listBackgroundTasks('chat', page);
    await expect(client.readCachedTasks?.('chat')).resolves.toMatchObject({ items: [task] });
  });

  it('uses the selected owner, passes opaque cursors on demand and only caches the first page', async () => {
    const client = createMobileBackgroundTaskClient(rpc, 'phone', 'desktop');
    expect(() => createMobileBackgroundTaskClient(rpc, 'phone', 'phone')).toThrow();
    await client.listBackgroundTasks('chat', page);
    expect(rpc.list).toHaveBeenCalledTimes(1);
    expect(rpc.list).toHaveBeenCalledWith({ conversationId: 'chat', ownerNodeId: 'desktop', limit: 20 });
    rpc.list.mockResolvedValueOnce({ items: [{ ...task, taskId: 'other' }] });
    await client.listBackgroundTasks('chat', { ...page, cursor: 'opaque-cursor' });
    expect(rpc.list).toHaveBeenLastCalledWith({ conversationId: 'chat', ownerNodeId: 'desktop', limit: 20, cursor: 'opaque-cursor' });
    expect(stored).not.toContain('opaque-cursor');
    await expect(client.readCachedTasks?.('chat')).resolves.toMatchObject({ items: [task] });
    await expect(client.readCachedTasks?.('another')).resolves.toBeUndefined();
    await expect(createMobileBackgroundTaskClient(rpc, 'phone', 'other').readCachedTasks?.('chat')).resolves.toBeUndefined();
    await expect(createMobileBackgroundTaskClient(rpc, 'other', 'desktop').readCachedTasks?.('chat')).resolves.toBeUndefined();
  });

  it('keeps offline previews read-only and never sends an outdated revision', async () => {
    const client = createMobileBackgroundTaskClient(rpc, 'phone', 'desktop');
    await client.listBackgroundTasks('chat', page);
    await expect(client.cancelBackgroundTask('chat', 'command', 6)).rejects.toThrow();
    rpc.list.mockRejectedValueOnce(new Error('offline'));
    await expect(client.listBackgroundTasks('chat', page)).rejects.toThrow('offline');
    const cached = await client.readCachedTasks?.('chat');
    expect(cached?.items).toEqual([task]);
    expect(cached?.syncedAt).toEqual(expect.any(Number));
    await expect(client.cancelBackgroundTask('chat', 'command', 7)).rejects.toThrow();
    expect(rpc.cancel).not.toHaveBeenCalled();
  });

  it('requires a fresh read after a lost receipt and reuses the operation identity for the same revision', async () => {
    const client = createMobileBackgroundTaskClient(rpc, 'phone', 'desktop');
    await client.listBackgroundTasks('chat', page);
    rpc.cancel.mockRejectedValueOnce(new Error('offline'));
    await expect(client.cancelBackgroundTask('chat', 'command', 7)).rejects.toThrow('offline');
    await expect(client.cancelBackgroundTask('chat', 'command', 7)).rejects.toThrow('refresh_required');
    expect(rpc.cancel).toHaveBeenCalledTimes(1);
    await client.listBackgroundTasks('chat', page);
    await expect(client.cancelBackgroundTask('chat', 'command', 7)).resolves.toMatchObject({ state: 'stopping', revision: 8 });
    expect(rpc.cancel.mock.calls[0]).toEqual([{
      conversationId: 'chat',
      ownerNodeId: 'desktop',
      taskId: 'command',
      expectedRevision: 7,
      operationId: 'background-cancel:00000000-0000-4000-8000-000000000001',
    }]);
    expect(rpc.cancel.mock.calls[1]).toEqual(rpc.cancel.mock.calls[0]);
    expect(randomUUID).toHaveBeenCalledTimes(1);
    await expect(client.readCachedTasks?.('chat')).resolves.toMatchObject({ items: [{ revision: 8, state: 'stopping' }] });
  });

  it('rejects unrelated results and does not lose a real receipt when secure storage fails', async () => {
    const client = createMobileBackgroundTaskClient(rpc, 'phone', 'desktop');
    rpc.list.mockResolvedValueOnce({ items: [{ ...task, ownerNodeId: 'other' }] });
    await expect(client.listBackgroundTasks('chat', page)).rejects.toThrow('scope_mismatch');
    expect(stored).toBeNull();
    await client.listBackgroundTasks('chat', page);
    rpc.cancel.mockResolvedValueOnce({ task: { ...task, conversationId: 'foreign' } });
    await expect(client.cancelBackgroundTask('chat', 'command', 7)).rejects.toThrow('receipt_mismatch');
    await client.listBackgroundTasks('chat', page);
    jest.mocked(SecureStore.setItemAsync).mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(client.cancelBackgroundTask('chat', 'command', 7)).resolves.toMatchObject({ state: 'stopping' });
  });
});
