import { createHtmlConversationBindingStorage } from '../htmlBindings';
import { readRelatedChats, stringifyRelatedChats } from '../relatedChats';

it('reads and writes a portable Wiki list with spaced IDs', () => {
  expect(readRelatedChats('[[Old chat]] second')).toEqual(['Old chat', 'second']);
  expect(stringifyRelatedChats(['Old chat', 'second'])).toBe('[[Old chat]] second');
});
it('edits only the target field inside HTML stores, preserving sibling and script-like note text', async () => {
  const note = { title: 'Note', text: 'hello </script> world', tags: ['Keep'], 'memeloop-relatedChats': '[[Old chat]] second' };
  const sibling = { title: 'Sibling', text: 'keep' };
  const wrap = (records: unknown[]) => `<script type="application/json" class="tiddlywiki-tiddler-store">${JSON.stringify(records).replace(/</g, '\\u003c')}</script>`;
  let html = `<html><script>unchanged()</script>${wrap([note, sibling])}<footer>keep</footer></html>`;
  const storage = await createHtmlConversationBindingStorage({
    read: () => Promise.resolve(html),
    write: value => {
      html = value;
      return Promise.resolve();
    },
  });
  expect(storage.searchTiddlerTitles('not')).toEqual(['Note']);
  await storage.updateRelatedChats('Note', 'New chat', 'first');
  expect(storage.getConversationBindings('New chat')).toEqual([{ title: 'Note', isDefault: true }]);
  expect(html).toContain('<script>unchanged()</script>');
  expect(html).toContain('<footer>keep</footer>');
  const data: unknown = JSON.parse(/class="tiddlywiki-tiddler-store">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? 'null');
  expect(data).toEqual([{ ...note, 'memeloop-relatedChats': '[[New chat]] [[Old chat]] second' }, sibling]);
  await storage.updateRelatedChats('Note', 'New chat', 'remove');
  expect(storage.getConversationBindings('New chat')).toEqual([]);
});
it('failed HTML writes are reported without changing the in-memory binding result', async () => {
  const html = '<script class="tiddlywiki-tiddler-store">[{"title":"Note","text":"keep"}]</script>';
  const storage = await createHtmlConversationBindingStorage({ read: () => Promise.resolve(html), write: () => Promise.reject(new Error('disk full')) });
  await expect(storage.updateRelatedChats('Note', 'chat', 'add')).rejects.toThrow('disk full');
  expect(storage.getConversationBindings('chat')).toEqual([]);
});
it('unsupported HTML formats fail explicitly instead of overwriting unrelated content', async () => {
  await expect(createHtmlConversationBindingStorage({ read: () => Promise.resolve('<html>not a Wiki</html>'), write: jest.fn() })).rejects.toThrow(
    'html_wiki_has_no_json_tiddler_store',
  );
});
it('serializes concurrent writes through separate storage instances for the same HTML file', async () => {
  let html = '<script class="tiddlywiki-tiddler-store">[{"title":"Note","text":"keep"}]</script>';
  const io = {
    key: 'isolated-concurrency-test.html',
    read: () => Promise.resolve(html),
    write: (value: string) => {
      html = value;
      return Promise.resolve();
    },
  };
  const first = await createHtmlConversationBindingStorage(io);
  const second = await createHtmlConversationBindingStorage(io);
  await Promise.all([first.updateRelatedChats('Note', 'one', 'add'), second.updateRelatedChats('Note', 'two', 'add')]);
  const refreshed = await createHtmlConversationBindingStorage(io);
  expect(refreshed.getConversationBindings('one')).toEqual([{ title: 'Note', isDefault: true }]);
  expect(refreshed.getConversationBindings('two')).toEqual([{ title: 'Note', isDefault: false }]);
});
