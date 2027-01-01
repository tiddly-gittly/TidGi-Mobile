import { useWorkspaceStore, type WikiState } from '../../store/workspace';
import { isWikiWorkspace } from '../../utils/workspaceRelations';
import { renderInLocalWiki, subscribeWikiReady } from '../WikiWebView/localWikiBridge';

export function resolveLocalWiki({ workspaces, defaultWorkspaceId }: WikiState, workspaceId: string) {
  // Match useAutoOpenDefaultWiki: only an unset default falls back to the
  // first folder Wiki. A deleted explicit default must not select another Wiki.
  const id = workspaceId === 'default' ? defaultWorkspaceId : workspaceId;
  const workspace = id === null
    ? workspaces.find(item => item.type === 'wiki')
    : workspaces.find(item => item.id === id);
  if (workspace && (isWikiWorkspace(workspace) || (workspaceId !== 'default' && workspace.type === 'html'))) return workspace;
}

export async function localWikiRender(workspaceId: string, text: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const workspace = resolveLocalWiki(useWorkspaceStore.getState(), workspaceId);
  if (!workspace) throw new Error(workspaceId === 'default' ? 'WIKI_SELECTION_REQUIRED' : 'WIKI_NOT_FOUND');
  const html = await renderInLocalWiki(workspace.id, text, signal);
  signal?.throwIfAborted();
  if (resolveLocalWiki(useWorkspaceStore.getState(), workspaceId)?.id !== workspace.id) throw new Error('WIKI_CHANGED');
  return html;
}

/** Retry source-only bubbles after a viewer boots or the default changes. */
export function subscribeLocalWikiReady(workspaceId: string, listener: () => void) {
  const current = () => resolveLocalWiki(useWorkspaceStore.getState(), workspaceId)?.id;
  let id = current();
  let unsubscribe = id ? subscribeWikiReady(id, listener) : undefined;
  const stop = useWorkspaceStore.subscribe(() => {
    const next = current();
    if (id === next) return;
    unsubscribe?.();
    id = next;
    unsubscribe = id ? subscribeWikiReady(id, listener) : undefined;
    listener();
  });
  return () => {
    unsubscribe?.();
    stop();
  };
}
