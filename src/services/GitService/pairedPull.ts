import { fetchWikiGitBundle } from '@memeloop/libp2p/browser';
import { Buffer } from 'buffer';
import { randomUUID } from 'expo-crypto';
import { ExternalStorage, toPlainPath } from 'expo-tiddlywiki-filesystem-android-external-storage';
import { ServerProvider, type ServerState } from '../../store/server';
import type { IWikiWorkspace } from '../../store/workspace';
import { deviceNetworkService } from '../DeviceNetworkService';
import { wikiAccess } from '../WikiStorageService/wikiAccess';
import { getCurrentBranch, gitHasChanges, gitResolveReference } from './index';

export type PairedPullResult = 'updated' | 'unchanged' | 'needs-merge' | 'wiki-open';

/** An HTTP tracking ref is meaningful only for the same, single TidGi source.
 * JGit also compares this URL with the actual repository config under lock. */
export function pairedWikiSource(workspace: IWikiWorkspace, servers: Partial<ServerState['servers']>) {
  const source = workspace.remoteSource;
  if (!source || workspace.isSubWiki || typeof ExternalStorage.gitFastForwardFromBundle !== 'function') return;
  if (!workspace.syncedServers.length) return { ...source, expectedOriginUrl: null };
  if (workspace.syncedServers.length !== 1 || source.workspaceId !== workspace.id) return;
  const server = servers[workspace.syncedServers[0].serverID];
  if (!server || server.provider !== ServerProvider.TidGiDesktop || server.useStandardGitProtocol) return;
  const expectedOriginUrl = `${server.uri.replace(/\/$/, '')}/tw-mobile-sync/git/${source.workspaceId}`;
  return { ...source, expectedOriginUrl };
}

/** Run under the same workspace queue as HTTP sync. Never push or change the configured remote. */
export async function pullPairedWiki(workspace: IWikiWorkspace, servers: ServerState['servers'], signal: AbortSignal): Promise<PairedPullResult> {
  const source = pairedWikiSource(workspace, servers);
  if (!source) throw new Error('wiki_git_source_required');
  signal.throwIfAborted();
  const access = wikiAccess(workspace.id);
  if (access.isOpen) return 'wiki-open';
  if (await gitHasChanges(workspace)) return 'needs-merge';
  const directory = toPlainPath(workspace.wikiFolderLocation);
  const branch = await getCurrentBranch(directory);
  const have = await gitResolveReference(workspace, 'HEAD');
  await deviceNetworkService.start();
  signal.throwIfAborted();
  const name = `peer-${randomUUID()}.bundle`;
  const file = `${directory}/.git/${name}`;
  let first = true;
  try {
    const status = await fetchWikiGitBundle(deviceNetworkService, source.peerId, { workspaceId: source.workspaceId, have }, async bytes => {
      await ExternalStorage.appendFileBase64(file, Buffer.from(bytes).toString('base64'), first);
      first = false;
    }, signal);
    signal.throwIfAborted();
    if (status === 'unchanged') return status;
    if (status === 'diverged') return 'needs-merge';
    // Only the checkout takes the storage queue. Wait for pending saves and
    // recheck the viewer immediately before JGit's locked clean/HEAD checks.
    return await access.applyWhileClosed<PairedPullResult>(
      async () => {
        const result = JSON.parse(await ExternalStorage.gitFastForwardFromBundle(directory, name, have, branch, source.expectedOriginUrl)) as {
          ok: boolean;
          changed?: boolean;
          error?: string;
        };
        if (!result.ok) {
          if (result.error === 'not_fast_forward' || result.error === 'worktree_not_clean' || result.error === 'head_changed') return 'needs-merge';
          throw new Error(result.error);
        }
        return result.changed ? 'updated' : 'unchanged';
      },
      result => result === 'updated',
      signal,
    );
  } finally {
    await ExternalStorage.deleteFile(file);
  }
}
