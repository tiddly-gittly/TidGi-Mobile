import type { AttachmentReference } from 'memeloop/mobile';
import type { MobileAttachmentFileStore } from './attachmentFileStore';
import type { AgentSqlDatabase } from './storagePort';
import { assertAttachmentContentHash, mobileAttachmentSha256 } from './storageShared';

export function syncStageKey(contentHash: string): string {
  return mobileAttachmentSha256(new TextEncoder().encode(`sync:${contentHash}`)).slice(7);
}

interface CacheContext {
  database(): Promise<AgentSqlDatabase>;
  attachmentFiles(): MobileAttachmentFileStore;
  enqueueMutation<T>(operation: () => Promise<T>): Promise<T>;
}

interface CachedObject {
  contentHash: string;
  size: number;
  fileUri: string | null;
  temporaryUri: string | null;
}

/** Only explicit peer downloads enter this index. Untagged objects, uploads and legacy rows are local. */
export class MobileAttachmentCache {
  private readonly active = new Map<string, { controller: AbortController; limit: number }>();

  constructor(private readonly context: CacheContext) {}

  public async download(
    reference: AttachmentReference,
    limit: number,
    signal: AbortSignal,
    transfer: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    signal.throwIfAborted();
    assertAttachmentContentHash(reference.contentHash);
    const { contentHash, size } = reference;
    if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(size) || size < 0 || size > limit) {
      throw new Error('mobile_attachment_cache_limit');
    }
    if (this.active.has(contentHash)) throw new Error('mobile_attachment_download_in_progress');
    const controller = new AbortController();
    const cancel = () => {
      controller.abort(signal.reason);
    };
    signal.addEventListener('abort', cancel, { once: true });
    this.active.set(contentHash, { controller, limit });
    try {
      await transfer(controller.signal);
      controller.signal.throwIfAborted();
    } finally {
      this.active.delete(contentHash);
      signal.removeEventListener('abort', cancel);
    }
  }

  /** Called on the write queue only when a peer actually delivered the first range. */
  public async reserve(database: AgentSqlDatabase, { contentHash, size }: AttachmentReference, signal?: AbortSignal): Promise<void> {
    const download = this.active.get(contentHash);
    if (!download || signal !== download.controller.signal) return;
    if (await database.getFirstAsync('SELECT 1 FROM attachments WHERE contentHash = ?', [contentHash])) return;
    await this.trim(database, download.limit - size, contentHash);
    signal.throwIfAborted();
    await database.runAsync('INSERT OR REPLACE INTO attachment_download_cache (contentHash, size) VALUES (?, ?)', [contentHash, size]);
  }

  public resize(limit: number): Promise<void> {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('mobile_attachment_cache_limit');
    for (const { controller } of this.active.values()) controller.abort();
    return this.context.enqueueMutation(async () => {
      await this.trim(await this.context.database(), limit);
      if (!limit) this.context.attachmentFiles().clearExports?.();
    });
  }

  /** Runs on the storage write queue. Never remove conversation references or the attachment root. */
  private async trim(database: AgentSqlDatabase, budget: number, incoming?: string): Promise<void> {
    const rows = await database.getAllAsync<CachedObject>(
      `SELECT c.contentHash, c.size, f.fileUri, s.temporaryUri FROM attachment_download_cache c
       LEFT JOIN attachment_file_objects f ON c.contentHash = f.contentHash
       LEFT JOIN attachment_sync_stages s ON c.contentHash = s.contentHash
       WHERE c.contentHash != ? ORDER BY c.rowid`,
      [incoming ?? ''],
    );
    const files = this.context.attachmentFiles();
    let reserved = rows.reduce((sum, row) => sum + row.size, 0);
    for (const { contentHash, size, fileUri, temporaryUri } of rows) {
      if (incoming && this.active.has(contentHash)) continue;
      if ((incoming || budget > 0) && reserved <= budget && (fileUri || temporaryUri)) continue;
      assertAttachmentContentHash(contentHash);
      if (fileUri && !files.isPublishedObject(fileUri, contentHash)) throw new Error('mobile_attachment_object_not_owned');
      if (temporaryUri && !files.isTemporary(temporaryUri, syncStageKey(contentHash))) throw new Error('mobile_attachment_object_not_owned');
      if (fileUri) await files.delete(fileUri);
      if (temporaryUri) await files.delete(temporaryUri);
      await database.withTransactionAsync(async () => {
        await database.runAsync('DELETE FROM attachment_sync_stages WHERE contentHash = ?', [contentHash]);
        await database.runAsync('DELETE FROM attachment_file_objects WHERE contentHash = ?', [contentHash]);
        await database.runAsync('DELETE FROM attachment_download_cache WHERE contentHash = ?', [contentHash]);
      });
      reserved -= size;
    }
    if (reserved > budget) throw new Error('mobile_attachment_cache_limit');
  }
}
