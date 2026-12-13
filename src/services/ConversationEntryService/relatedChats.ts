import { parseStringArray } from '../WikiStorageService/tiddlerFileParser';

export const RELATED_CHATS_FIELD = 'memeloop-relatedChats';
export type RelatedChatAction = 'add' | 'first' | 'remove';

export function readRelatedChats(value: unknown): string[] {
  const values: unknown[] = typeof value === 'string' ? parseStringArray(value) : Array.isArray(value) ? value as unknown[] : [];
  return [...new Set(values.filter((item): item is string => typeof item === 'string' && item.length > 0))];
}

export function changeRelatedChats(current: readonly string[], conversationId: string, action: RelatedChatAction): string[] {
  if (!conversationId.trim()) throw new Error('invalid_conversation_id');
  const others = current.filter(id => id !== conversationId);
  if (action === 'first') return [conversationId, ...others];
  if (action === 'remove') return others;
  return current.includes(conversationId) ? [...current] : [...current, conversationId];
}

export function stringifyRelatedChats(ids: readonly string[]): string {
  return ids.map(id => {
    if (/\s/.test(id)) {
      if (id.includes(']]')) throw new Error('conversation_id_cannot_be_represented_as_wiki_list');
      return `[[${id}]]`;
    }
    return id;
  }).join(' ');
}
