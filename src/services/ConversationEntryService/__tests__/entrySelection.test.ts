import { conversationIdFromUrl, selectConversationEntry } from '../entrySelection';

describe('conversation entry selection', () => {
  const exists = jest.fn((id: string) => Promise.resolve(['default', 'linked'].includes(id)));
  const create = jest.fn(() => Promise.resolve('fresh'));
  const entry = { recentConversationId: 'recent', exists, create };
  beforeEach(() => jest.clearAllMocks());
  it('explicit Wiki conversation overrides device default', async () => {
    await expect(selectConversationEntry({ ...entry, requestedConversationId: 'linked', defaultConversationId: 'default' })).resolves.toBe('linked');
    expect(create).not.toHaveBeenCalled();
  });
  it('opens a valid device default before the most recent conversation', async () => {
    await expect(selectConversationEntry({ ...entry, defaultConversationId: 'default' })).resolves.toBe('default');
    expect(create).not.toHaveBeenCalled();
  });
  it.each([undefined, 'gone'])('reuses the first active conversation on repeated entry with default %s', async defaultConversationId => {
    for (let visit = 0; visit < 4; visit++) {
      await expect(selectConversationEntry({ ...entry, defaultConversationId })).resolves.toBe('recent');
    }
    expect(create).not.toHaveBeenCalled();
  });
  it('creates only when empty and reuses that conversation on the next visit', async () => {
    const first = await selectConversationEntry({ ...entry, defaultConversationId: 'gone', recentConversationId: undefined });
    expect(first).toBe('fresh');
    await expect(selectConversationEntry({ ...entry, recentConversationId: first })).resolves.toBe(first);
    expect(create).toHaveBeenCalledTimes(1);
  });
  it('does not redirect a broken explicit link or create a conversation', async () => {
    await expect(selectConversationEntry({ ...entry, requestedConversationId: 'gone', defaultConversationId: 'default' })).rejects.toThrow('conversation_not_found');
    expect(create).not.toHaveBeenCalled();
  });
  it('decodes portable Wiki links without leaking into other URL routes', () => {
    expect(conversationIdFromUrl('tidgi://agent?conversationId=chat%20%E4%B8%80')).toBe('chat 一');
    expect(conversationIdFromUrl('tidgi://agent?agentId=old')).toBe('old');
    for (
      const url of [
        'https://agent?conversationId=a',
        'tidgi://wiki?conversationId=a',
        'tidgi://agent?conversationId=',
        'tidgi://agent?conversationId=a&agentId=b',
        'tidgi://agent?conversationId=a&conversationId=b',
        'not a url',
      ]
    ) {
      expect(conversationIdFromUrl(url)).toBeUndefined();
    }
  });
});
