import type { IWorkspace } from '../../store/workspace';
/** Same remote workspace ID on a different desktop is a different import source. */
export function importedRemoteWorkspaceIds(peerId: string, workspaces: readonly IWorkspace[]): Set<string> {
  return new Set(workspaces.flatMap(workspace => workspace.type !== 'webpage' && workspace.remoteSource?.peerId === peerId ? [workspace.remoteSource.workspaceId] : []));
}
