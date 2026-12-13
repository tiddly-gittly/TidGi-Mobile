import { sameConversationInboxDeliveryIntent } from 'memeloop/mobile';
import type { ConversationInboxBatch, ConversationInboxCoordinatorStore, ConversationInboxDelivery } from 'memeloop/mobile';
import type { AgentSqlDatabase } from './storagePort';

/** Indexed, device-local inbox sharing the chat database mutation queue. */
export class MobileConversationInboxStore implements ConversationInboxCoordinatorStore {
  constructor(private readonly database: () => Promise<AgentSqlDatabase>, private readonly enqueue: <T>(work: () => Promise<T>) => Promise<T>) {}

  private async ready() {
    const database = await this.database();
    await database.execAsync(
      'CREATE TABLE IF NOT EXISTS conversation_inbox (sequence INTEGER PRIMARY KEY AUTOINCREMENT, sourceId TEXT NOT NULL, deliveryId TEXT NOT NULL, targetId TEXT NOT NULL, payload TEXT NOT NULL, batchId TEXT, UNIQUE(sourceId, deliveryId));' +
        'CREATE INDEX IF NOT EXISTS conversation_inbox_pending ON conversation_inbox(targetId, batchId, sequence);' +
        'CREATE TABLE IF NOT EXISTS conversation_inbox_batches (conversationId TEXT NOT NULL, batchId TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(conversationId, batchId));' +
        'CREATE INDEX IF NOT EXISTS conversation_inbox_recovery ON conversation_inbox(batchId, sequence);' +
        'CREATE INDEX IF NOT EXISTS conversation_inbox_wake_recovery ON conversation_inbox_batches(batchId);',
    );
    return database;
  }

  private parse(row: { sequence: number; payload: string }): ConversationInboxDelivery {
    return { ...JSON.parse(row.payload) as ConversationInboxDelivery, sequence: row.sequence };
  }

  async listPending({ conversationId, afterSequence = 0, limit = 100 }: { conversationId?: string; afterSequence?: number; limit?: number }): Promise<ConversationInboxDelivery[]> {
    const database = await this.ready();
    const rows = await database.getAllAsync<{ sequence: number; payload: string }>(
      'SELECT sequence, payload FROM conversation_inbox WHERE batchId IS NULL AND sequence > ?' + (conversationId === undefined ? '' : ' AND targetId=?') +
        ' ORDER BY sequence LIMIT ?',
      [afterSequence, ...(conversationId === undefined ? [] : [conversationId]), Math.min(100, Math.max(1, limit))],
    );
    return rows.map(row => this.parse(row));
  }

  async listWakeBatches({ afterBatchId = '', limit = 100 }: { afterBatchId?: string; limit?: number }): Promise<ConversationInboxBatch[]> {
    const database = await this.ready();
    const rows = await database.getAllAsync<{ payload: string }>(
      "SELECT payload FROM conversation_inbox_batches WHERE batchId LIKE 'wake:%' AND batchId>? ORDER BY batchId LIMIT ?",
      [afterBatchId, Math.min(100, Math.max(1, limit))],
    );
    return rows.map(row => JSON.parse(row.payload) as ConversationInboxBatch);
  }

  async getDelivery(sourceConversationId: string, deliveryId: string) {
    const database = await this.ready();
    const row = await database.getFirstAsync<{ sequence: number; payload: string }>('SELECT sequence, payload FROM conversation_inbox WHERE sourceId=? AND deliveryId=?', [
      sourceConversationId,
      deliveryId,
    ]);
    return row ? this.parse(row) : undefined;
  }

  async appendDeliveryIfAbsent(delivery: Omit<ConversationInboxDelivery, 'sequence'>) {
    return this.enqueue(async () => {
      const database = await this.ready();
      let stored!: ConversationInboxDelivery;
      await database.withTransactionAsync(async () => {
        await database.runAsync('INSERT INTO conversation_inbox(sourceId, deliveryId, targetId, payload) VALUES(?,?,?,?) ON CONFLICT(sourceId, deliveryId) DO NOTHING', [
          delivery.sourceConversationId,
          delivery.deliveryId,
          delivery.targetConversationId,
          JSON.stringify(delivery),
        ]);
        const row = await database.getFirstAsync<{ sequence: number; payload: string }>('SELECT sequence, payload FROM conversation_inbox WHERE sourceId=? AND deliveryId=?', [
          delivery.sourceConversationId,
          delivery.deliveryId,
        ]);
        if (!row) throw new Error('conversation_inbox_write_missing');
        stored = this.parse(row);
        if (!sameConversationInboxDeliveryIntent(stored, delivery)) throw new Error('conversation_inbox_delivery_conflict');
      });
      return stored;
    });
  }

  async freezeBatch(input: { conversationId: string; batchId: string; limit: number; maxBytes: number; createdAt: number }): Promise<ConversationInboxBatch> {
    return this.enqueue(async () => {
      const database = await this.ready();
      let batch!: ConversationInboxBatch;
      await database.withTransactionAsync(async () => {
        const previous = await database.getFirstAsync<{ payload: string }>('SELECT payload FROM conversation_inbox_batches WHERE conversationId=? AND batchId=?', [
          input.conversationId,
          input.batchId,
        ]);
        if (previous) {
          batch = JSON.parse(previous.payload) as ConversationInboxBatch;
          return;
        }
        const rows = await database.getAllAsync<{ sequence: number; payload: string }>(
          'SELECT sequence, payload FROM conversation_inbox WHERE targetId=? AND batchId IS NULL ORDER BY sequence LIMIT ?',
          [input.conversationId, input.limit],
        );
        batch = { conversationId: input.conversationId, batchId: input.batchId, createdAt: input.createdAt, deliveries: [] };
        for (const row of rows) {
          batch.deliveries.push(this.parse(row));
          if (new TextEncoder().encode(JSON.stringify(batch)).byteLength > input.maxBytes) {
            batch.deliveries.pop();
            if (!batch.deliveries.length) throw new Error('conversation_inbox_batch_too_large');
            break;
          }
        }
        await database.runAsync('INSERT INTO conversation_inbox_batches(conversationId, batchId, payload) VALUES(?,?,?)', [
          input.conversationId,
          input.batchId,
          JSON.stringify(batch),
        ]);
        for (const delivery of batch.deliveries) {
          await database.runAsync('UPDATE conversation_inbox SET batchId=? WHERE sequence=? AND batchId IS NULL', [input.batchId, delivery.sequence]);
        }
      });
      return batch;
    });
  }
}
