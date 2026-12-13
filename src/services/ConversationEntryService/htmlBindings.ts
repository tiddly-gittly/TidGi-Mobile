import type { ConversationBindingStorage } from './port';
import { changeRelatedChats, readRelatedChats, RELATED_CHATS_FIELD, stringifyRelatedChats } from './relatedChats';

const mutationQueues = new Map<string, Promise<unknown>>();

interface Store {
  start: number;
  end: number;
  records: unknown[];
}
function storesInHtml(html: string): Store[] {
  const stores: Store[] = [];
  const scripts = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  let match: RegExpExecArray | null;
  while ((match = scripts.exec(html)) !== null) {
    const classes = /\bclass\s*=\s*["']([^"']*)["']/i.exec(match[1])?.[1]?.split(/\s+/) ?? [];
    if (!classes.includes('tiddlywiki-tiddler-store')) continue;
    const parsed: unknown = JSON.parse(match[2]);
    if (!Array.isArray(parsed)) throw new Error('invalid_html_tiddler_store');
    const start = match.index + match[0].indexOf('>') + 1;
    stores.push({ start, end: start + match[2].length, records: parsed as unknown[] });
  }
  if (!stores.length) throw new Error('html_wiki_has_no_json_tiddler_store');
  return stores;
}
function isTiddler(value: unknown): value is Record<string, unknown> & { title: string } {
  return value !== null && typeof value === 'object' && 'title' in value && typeof value.title === 'string';
}
function tiddlers(stores: Store[]): Map<string, Record<string, unknown>> {
  const result = new Map<string, Record<string, unknown>>();
  for (const store of stores) for (const record of store.records) if (isTiddler(record)) result.set(record.title, record);
  return result;
}

/** Edit only the serialized Wiki stores, preserving the surrounding HTML and all other fields. */
export async function createHtmlConversationBindingStorage(io: { key?: string; read(): Promise<string>; write(html: string): Promise<void> }): Promise<ConversationBindingStorage> {
  let snapshot = tiddlers(storesInHtml(await io.read()));
  let pending: Promise<unknown> = Promise.resolve();
  return {
    searchTiddlerTitles: query =>
      [...snapshot.keys()].filter(title => !title.startsWith('$:/') && title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())).sort().slice(0, 50),
    getConversationBindings: conversationId =>
      [...snapshot].flatMap(([title, record]) => {
        const ids = readRelatedChats(record[RELATED_CHATS_FIELD]);
        return ids.includes(conversationId) ? [{ title, isDefault: ids[0] === conversationId }] : [];
      }),
    updateRelatedChats(title, conversationId, action) {
      const previous = io.key ? mutationQueues.get(io.key) ?? Promise.resolve() : pending;
      const operation = previous.then(async () => {
        const html = await io.read();
        const stores = storesInHtml(html);
        const records = tiddlers(stores);
        const existing = records.get(title);
        if (!existing) throw new Error('note_not_found');
        const ids = changeRelatedChats(readRelatedChats(existing[RELATED_CHATS_FIELD]), conversationId, action);
        let result = html;
        for (const store of [...stores].reverse()) {
          if (!store.records.some(record => isTiddler(record) && record.title === title)) continue;
          const updated = store.records.map(record => {
            if (!isTiddler(record) || record.title !== title) return record;
            const item = { ...record };
            if (ids.length) item[RELATED_CHATS_FIELD] = stringifyRelatedChats(ids);
            else delete item['memeloop-relatedChats'];
            return item;
          });
          // A literal closing script tag in note text must remain JSON data.
          const serialized = JSON.stringify(updated).replace(/</g, '\\u003c');
          result = result.slice(0, store.start) + serialized + result.slice(store.end);
        }
        await io.write(result);
        snapshot = tiddlers(storesInHtml(result));
        return ids;
      });
      pending = operation.then(() => undefined, () => undefined);
      if (io.key) {
        const key = io.key;
        const settled = pending;
        mutationQueues.set(key, settled);
        void settled.then(() => {
          if (mutationQueues.get(key) === settled) mutationQueues.delete(key);
        });
      }
      return operation;
    },
  };
}
