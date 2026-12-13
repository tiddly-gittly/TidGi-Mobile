import Database from 'better-sqlite3';
import type { ConversationInboxDelivery } from 'memeloop/mobile';
import { MobileConversationInboxStore } from '../conversationInboxStore';
import type { AgentSqlDatabase } from '../storagePort';

it('persists idempotent deliveries and frozen batches across store recreation', async () => {
  const sqlite = new Database(':memory:');
  const database: AgentSqlDatabase = {
    execAsync: sql => {
      sqlite.exec(sql);
      return Promise.resolve();
    },
    runAsync: (sql, values = []) => Promise.resolve({ changes: sqlite.prepare(sql).run(...values).changes }),
    getFirstAsync: <T>(sql: string, values = []) => Promise.resolve((sqlite.prepare(sql).get(...values) as T | undefined) ?? null),
    getAllAsync: <T>(sql: string, values = []) => Promise.resolve(sqlite.prepare(sql).all(...values) as T[]),
    withTransactionAsync: async work => {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        await work();
        sqlite.exec('COMMIT');
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const make = () => new MobileConversationInboxStore(() => Promise.resolve(database), work => work());
  const delivery: Omit<ConversationInboxDelivery, 'sequence'> = {
    deliveryId: 'one',
    sourceConversationId: 'source',
    sourceTitle: 'Source',
    targetConversationId: 'target',
    messages: [{ messageId: 'm', author: 'User', preview: 'hello' }],
    createdAt: 1,
  };
  try {
    const first = make();
    const saved = await first.appendDeliveryIfAbsent(delivery);
    expect(await first.appendDeliveryIfAbsent(delivery)).toEqual(saved);
    await expect(first.appendDeliveryIfAbsent({ ...delivery, targetConversationId: 'other' })).rejects.toThrow('conversation_inbox_delivery_conflict');
    const batchInput = { conversationId: 'target', batchId: 'round-1', limit: 16, maxBytes: 49152, createdAt: 2 };
    const batch = await first.freezeBatch(batchInput);
    expect(batch.deliveries).toEqual([saved]);
    const reopened = make();
    expect(await reopened.getDelivery('source', 'one')).toEqual(saved);
    await reopened.appendDeliveryIfAbsent({ ...delivery, deliveryId: 'two' });
    expect((await reopened.listPending({ afterSequence: 0 })).map(item => item.deliveryId)).toEqual(['two']);
    expect(await reopened.freezeBatch(batchInput)).toEqual(batch);
    expect((await reopened.freezeBatch({ ...batchInput, batchId: 'round-2' })).deliveries.map(item => item.deliveryId)).toEqual(['two']);
    expect((await reopened.freezeBatch({ ...batchInput, conversationId: 'other', batchId: 'empty' })).deliveries).toEqual([]);
    await reopened.appendDeliveryIfAbsent({ ...delivery, deliveryId: 'third', targetConversationId: 'other' });
    expect((await reopened.freezeBatch({ ...batchInput, conversationId: 'other', batchId: 'empty' })).deliveries).toEqual([]);
    await expect(reopened.freezeBatch({ ...batchInput, conversationId: 'other', batchId: 'tiny', maxBytes: 1 })).rejects.toThrow('conversation_inbox_batch_too_large');
    expect((await reopened.freezeBatch({ ...batchInput, conversationId: 'other', batchId: 'wake:retry' })).deliveries).toHaveLength(1);
    expect((await make().listWakeBatches({})).map(item => item.batchId)).toEqual(['wake:retry']);
  } finally {
    sqlite.close();
  }
});
