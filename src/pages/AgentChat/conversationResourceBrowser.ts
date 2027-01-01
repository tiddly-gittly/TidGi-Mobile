import type { Device } from 'memeloop';
import type { ConversationResource } from 'memeloop/mobile';
import { deviceNetworkService } from '../../services/DeviceNetworkService';
import type { IWorkspace } from '../../store/workspace';

export type WikiResource = Extract<ConversationResource, { type: 'wiki' }>;
export interface FolderPage {
  path: string;
  parent: string | null;
  folders: string[];
  offset: number;
  nextOffset?: number;
}

export function localWikis(workspaces: readonly IWorkspace[], nodeId: string): WikiResource[] {
  return workspaces.flatMap(workspace =>
    workspace.type !== 'webpage' && workspace.type !== 'html' && !workspace.isSubWiki
      ? [{ type: 'wiki', nodeId, workspaceId: workspace.id, name: workspace.name.trim() || workspace.id }]
      : []
  );
}

export function pairedDevice(device: Device) {
  return device.trusted === true && device.trustMode === 'local-pairing';
}

function validLocation(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && !value.includes('\0');
}

export function childPath(path: string, name: string) {
  const separator = path.startsWith('/') ? '/' : '\\';
  return `${path}${path.endsWith(separator) ? '' : separator}${name}`;
}

/** Direct pairing only. Never substitute a local catalog or the Wiki import directory. */
export function remoteResourceBrowser(conversationId: string, localPeerId: string, peerId: string, signal: AbortSignal) {
  const tools = deviceNetworkService.pairedScriptDevices(localPeerId).on(peerId, signal, { conversationId, allows: () => true });
  return {
    async wikis(): Promise<WikiResource[]> {
      const result = await tools.call('wiki-list') as { workspaces?: Array<{ workspaceId: string; title: string } | null> } | null;
      if (!Array.isArray(result?.workspaces)) throw new Error('invalid_remote_wiki_list');
      const unique = new Map<string, WikiResource>();
      for (const entry of result.workspaces) {
        if (!entry || !validLocation(entry.workspaceId) || typeof entry.title !== 'string') throw new Error('invalid_remote_wiki');
        const { workspaceId, title } = entry;
        unique.set(workspaceId, { type: 'wiki', nodeId: peerId, workspaceId, name: title.trim() || workspaceId });
      }
      return [...unique.values()];
    },
    async folders(path?: string, offset?: number): Promise<FolderPage> {
      const page = await tools.call('folder-list', { ...(path !== undefined && { path }), ...(offset !== undefined && { offset }) }) as FolderPage | null;
      if (
        !page || !validLocation(page.path) || (page.parent !== null && !validLocation(page.parent)) ||
        !Array.isArray(page.folders) ||
        !page.folders.every(name => validLocation(name) && name !== '.' && name !== '..' && !name.includes('/') && (page.path.startsWith('/') || !name.includes('\\'))) ||
        page.offset !== (offset ?? 0) || (offset !== undefined && page.path !== path) ||
        (page.nextOffset !== undefined && (page.folders.length === 0 || page.nextOffset !== page.offset + page.folders.length))
      ) throw new Error('invalid_remote_folder_page');
      return page;
    },
  };
}
