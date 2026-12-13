import { conversationIdFromUrl, selectConversationEntry } from '../entrySelection';

describe('conversation entry selection', () => {
  const exists = jest.fn((id: string) => Promise.resolve(['default', 'linked'].includes(id)));
  const create = jest.fn(() => Promise.resolve('fresh'));
  beforeEach(() => jest.clearAllMocks());
  it('explicit Wiki conversation overrides device default', async () => {
    await expect(selectConversationEntry({ requestedConversationId: 'linked', defaultConversationId: 'default', exists, create })).resolves.toBe('linked');
    expect(create).not.toHaveBeenCalled();
  });
  it('opens a configured existing default and creates each time when unset', async () => {
    await expect(selectConversationEntry({ defaultConversationId: 'default', exists, create })).resolves.toBe('default');
    await selectConversationEntry({ exists, create });
    await selectConversationEntry({ exists, create });
    expect(create).toHaveBeenCalledTimes(2);
  });
  it('uses a fresh conversation for a removed default but does not redirect a broken explicit link', async () => {
    await expect(selectConversationEntry({ defaultConversationId: 'gone', exists, create })).resolves.toBe('fresh');
    await expect(selectConversationEntry({ requestedConversationId: 'gone', defaultConversationId: 'default', exists, create })).rejects.toThrow('conversation_not_found');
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
