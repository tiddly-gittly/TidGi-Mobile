export async function selectConversationEntry(input: {
  requestedConversationId?: string;
  defaultConversationId?: string;
  /** First item in the loaded active directory, or undefined when empty. */
  recentConversationId: string | undefined;
  exists(id: string): Promise<boolean>;
  create(): Promise<string>;
}): Promise<string> {
  if (input.requestedConversationId) {
    if (!await input.exists(input.requestedConversationId)) throw new Error('conversation_not_found');
    return input.requestedConversationId;
  }
  if (input.defaultConversationId && await input.exists(input.defaultConversationId)) return input.defaultConversationId;
  return input.recentConversationId ?? input.create();
}

export function conversationIdFromUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'tidgi:' || parsed.hostname !== 'agent' || (parsed.pathname !== '' && parsed.pathname !== '/')) return undefined;
    if (parsed.searchParams.getAll('conversationId').length > 1 || parsed.searchParams.getAll('agentId').length > 1) return undefined;
    const canonical = parsed.searchParams.get('conversationId');
    const legacy = parsed.searchParams.get('agentId');
    if (canonical && legacy && canonical !== legacy) return undefined;
    const id = canonical ?? legacy;
    return id && id.trim() ? id : undefined;
  } catch {
    return undefined;
  }
}
