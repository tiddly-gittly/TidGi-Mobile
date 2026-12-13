import type { IWorkspace } from '../../../store/workspace';
import { importedRemoteWorkspaceIds } from '../importedSources';
it('matches stable workspace IDs within the owning desktop and follows local deletion', () => {
  const workspaces = [{ id: 'local', type: 'wiki', name: 'Renamed locally', remoteSource: { peerId: 'desktop-a', workspaceId: 'same-id' } }] as IWorkspace[];
  expect([...importedRemoteWorkspaceIds('desktop-a', workspaces)]).toEqual(['same-id']);
  expect([...importedRemoteWorkspaceIds('desktop-b', workspaces)]).toEqual([]);
  expect([...importedRemoteWorkspaceIds('desktop-a', [])]).toEqual([]);
});
