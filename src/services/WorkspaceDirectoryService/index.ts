import { type Device, WORKSPACE_IMPORT_RPC_METHODS } from 'memeloop/device-network';
import { type ImportQRData, isImportQRData } from '../../utils/importQRCode';
import { deviceNetworkService } from '../DeviceNetworkService';

export const WORKSPACE_DIRECTORY_METHOD = WORKSPACE_IMPORT_RPC_METHODS.list;
export const WORKSPACE_IMPORT_METHOD = WORKSPACE_IMPORT_RPC_METHODS.getImportData;
export interface RemoteWorkspaceEntry {
  workspaceId: string;
  workspaceName: string;
  syncType: 'git' | 'html';
  available: boolean;
  reason?: string;
}
export interface WorkspaceDirectoryResponse {
  version: 1;
  workspaces: RemoteWorkspaceEntry[];
}
export function isPairedDesktop(device: Device): boolean {
  return device.trusted === true && device.platform === 'desktop';
}
async function requirePairedDesktop(peerId: string): Promise<void> {
  await deviceNetworkService.start();
  const device = (await deviceNetworkService.listDevices()).find(candidate => candidate.peerId === peerId);
  if (!device || !isPairedDesktop(device)) throw new Error('workspace_directory_untrusted');
}
export async function loadRemoteWorkspaceDirectory(peerId: string, signal?: AbortSignal): Promise<RemoteWorkspaceEntry[]> {
  await requirePairedDesktop(peerId);
  const response = await deviceNetworkService.sendRpc<unknown>(peerId, WORKSPACE_DIRECTORY_METHOD, { version: 1 }, { signal });
  if (!response || typeof response !== 'object' || !('version' in response) || response.version !== 1 || !('workspaces' in response) || !Array.isArray(response.workspaces)) {
    throw new Error('workspace_directory_invalid');
  }
  const ids = new Set<string>();
  return response.workspaces.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object') throw new Error('workspace_directory_invalid');
    const value = entry as Partial<RemoteWorkspaceEntry>;
    if (
      typeof value.workspaceId !== 'string' || !value.workspaceId || ids.has(value.workspaceId) || typeof value.workspaceName !== 'string' ||
      (value.syncType !== 'git' && value.syncType !== 'html') || typeof value.available !== 'boolean' || (value.reason !== undefined && typeof value.reason !== 'string')
    ) throw new Error('workspace_directory_invalid');
    ids.add(value.workspaceId);
    return {
      workspaceId: value.workspaceId,
      workspaceName: value.workspaceName,
      syncType: value.syncType,
      available: value.available,
      ...(value.reason ? { reason: value.reason } : {}),
    };
  });
}
export async function loadRemoteWorkspaceImportData(peerId: string, workspaceId: string, signal?: AbortSignal): Promise<ImportQRData> {
  await requirePairedDesktop(peerId);
  const response = await deviceNetworkService.sendRpc<unknown>(peerId, WORKSPACE_IMPORT_METHOD, { version: 1, workspaceId }, { signal });
  if (!isImportQRData(response) || response.workspaceId !== workspaceId) throw new Error('workspace_directory_invalid');
  const url = new URL(response.baseUrl);
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) throw new Error('workspace_directory_invalid');
  return response;
}
