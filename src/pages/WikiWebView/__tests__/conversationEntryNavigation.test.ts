import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { transpileModule } from 'typescript';
import { openConversationEntryUrl } from '../../../services/ConversationEntryService/navigation';

const mockNavigate = jest.fn();
jest.mock('../../../utils/RootNavigation', () => ({
  navigationReference: {
    isReady: () => true,
    navigate: (...arguments_: unknown[]) => {
      mockNavigate(...arguments_);
    },
  },
}));
it('Wiki links navigate to the explicitly linked conversation', () => {
  expect(openConversationEntryUrl('tidgi://agent?conversationId=Linked%20chat')).toBe(true);
  expect(mockNavigate).toHaveBeenCalledWith('AgentChat', expect.objectContaining({ conversationId: 'Linked chat' }));
  expect(openConversationEntryUrl('https://example.com')).toBe(false);
});
it('the note toolbar opens the first related-chat list member using the portable deep link', () => {
  const source = readFileSync(resolve(__dirname, '../../../../plugins/src/expo-file-system-syncadaptor/openRelatedConversation.ts'), 'utf8');
  const exportsObject: { startup?: () => void } = {};
  let handler: ((event: { tiddlerTitle: string }) => boolean) | undefined;
  const location = { href: '' };
  const getTiddler = jest.fn(() => ({ getFieldList: () => ['Default chat 一', 'other'] }));
  runInNewContext(transpileModule(source, {}).outputText, {
    exports: exportsObject,
    window: { location },
    $tw: {
      wiki: { getTiddler },
      rootWidget: {
        addEventListener: (_name: string, listener: typeof handler) => {
          handler = listener;
        },
      },
    },
  });
  exportsObject.startup?.();
  expect(handler?.({ tiddlerTitle: 'My note' })).toBe(false);
  expect(getTiddler).toHaveBeenCalledWith('My note');
  expect(location.href).toBe('tidgi://agent?conversationId=Default%20chat%20%E4%B8%80');
});
