import { type WikiWebRequest, type WikiWebResponse, wikiWebRpc } from '@memeloop/tiddlywiki/web';
import { Buffer } from 'buffer';
import { gunzipSync } from 'fflate';
import { deviceNetworkService } from '../../services/DeviceNetworkService';

export async function remoteWikiRequest(peerId: string, request: WikiWebRequest, signal?: AbortSignal): Promise<WikiWebResponse> {
  signal?.throwIfAborted();
  wikiWebRpc.assertParameters(request);
  const response = await deviceNetworkService.sendRpc<unknown>(peerId, wikiWebRpc.method, request, { signal });
  signal?.throwIfAborted();
  if (!response || typeof response !== 'object') throw new Error('invalid_wiki_response');
  const { status, headers, body, gzip } = response as Record<string, unknown>;
  if (
    typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599 ||
    !headers || typeof headers !== 'object' || Array.isArray(headers) ||
    typeof body !== 'string' || (gzip !== undefined && gzip !== true)
  ) throw new Error('invalid_wiki_response');
  const fields = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key, String(value)]));
  if (!gzip) return { status, headers: fields, body };
  const compressed = Buffer.from(body, 'base64');
  // gunzipSync allocates from the untrusted gzip footer before inflating.
  if (compressed.length < 18 || compressed.readUInt32LE(compressed.length - 4) > 64 * 1024 * 1024) throw new Error('invalid_wiki_gzip');
  const bytes = gunzipSync(compressed);
  return { status, headers: fields, body: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8') };
}
