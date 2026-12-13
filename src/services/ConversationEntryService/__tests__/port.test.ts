import { createMobileConversationBindingPort, type MobileConversationBindingDependencies } from '../port';

function fixture() {
  let selected: string | undefined = 'old';
  const storage = {
    searchTiddlerTitles: jest.fn(() => ['Note']),
    getConversationBindings: jest.fn(() => [{ title: 'Note', isDefault: true }]),
    updateRelatedChats: jest.fn(() => Promise.resolve(['chat'])),
  };
  const dependencies: MobileConversationBindingDependencies = {
    workspaces: () => [{ id: 'one', name: 'Local notes', type: 'wiki', wikiFolderLocation: '/one', syncedServers: [] }, {
      id: 'offline',
      name: 'Offline',
      type: 'wiki',
      wikiFolderLocation: '/offline',
      syncedServers: [],
    }],
    ready: jest.fn(workspace => workspace.id === 'offline' ? Promise.reject(new Error('offline')) : Promise.resolve(storage)),
    defaultConversationId: () => selected,
    setDefaultConversationId: id => {
      selected = id;
    },
    ensureConversation: jest.fn(() => Promise.resolve()),
    changed: jest.fn(),
  };
  return { dependencies, storage, port: createMobileConversationBindingPort(dependencies) };
}
it('device defaults do not read any Wiki and stale clearing cannot unset a newer selection', async () => {
  const { dependencies, port } = fixture();
  await expect(port.isDeviceDefault('old')).resolves.toBe(true);
  await port.setDeviceDefault('chat', true);
  await port.setDeviceDefault('old', false);
  await expect(port.isDeviceDefault('chat')).resolves.toBe(true);
  await port.setDeviceDefault('chat', false);
  await expect(port.isDeviceDefault('chat')).resolves.toBe(false);
  expect(dependencies.ready).not.toHaveBeenCalled();
});
it('reads only the selected local workspace and preserves title/default mapping', async () => {
  const { dependencies, port } = fixture();
  await expect(port.listBindings('one', 'chat')).resolves.toEqual([{ workspaceId: 'one', workspaceName: 'Local notes', tiddlerTitle: 'Note', isDefault: true }]);
  await expect(port.searchTiddlers('one', 'no')).resolves.toEqual(['Note']);
  expect(dependencies.ready).toHaveBeenCalledTimes(2);
  expect(dependencies.ready).not.toHaveBeenCalledWith(expect.objectContaining({ id: 'offline' }));
});
it('writes add/default/remove through the storage queue and notifies only after success', async () => {
  const { dependencies, storage, port } = fixture();
  const target = { workspaceId: 'one', tiddlerTitle: 'Note' };
  await port.addBinding('chat', target);
  await port.setTiddlerDefault('chat', target);
  await port.removeBinding('chat', target);
  expect(storage.updateRelatedChats.mock.calls).toEqual([['Note', 'chat', 'add'], ['Note', 'chat', 'first'], ['Note', 'chat', 'remove']]);
  expect(dependencies.ensureConversation).toHaveBeenCalledTimes(2);
  expect(dependencies.changed).toHaveBeenCalledTimes(3);
  storage.updateRelatedChats.mockRejectedValueOnce(new Error('disk full'));
  await expect(port.addBinding('chat', target)).rejects.toThrow('disk full');
  expect(dependencies.changed).toHaveBeenCalledTimes(3);
});
it('aborted reads do not touch storage', async () => {
  const { dependencies, port } = fixture();
  const abort = new AbortController();
  abort.abort(new Error('closed'));
  await expect(port.searchTiddlers('one', '', { signal: abort.signal })).rejects.toThrow('closed');
  expect(dependencies.ready).not.toHaveBeenCalled();
});
