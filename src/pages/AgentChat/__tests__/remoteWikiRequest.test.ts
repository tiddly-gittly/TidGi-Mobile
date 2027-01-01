import { gzipSync } from 'node:zlib';
import { remoteWikiRequest } from '../remoteWikiRequest';

const mockSend = jest.fn<Promise<unknown>, unknown[]>();
jest.mock('../../../services/DeviceNetworkService', () => ({ deviceNetworkService: { sendRpc: (...parameters: unknown[]) => mockSend(...parameters) } }));
const request = { workspaceId: 'project', path: '/', method: 'RENDER' as const, body: '!! Title' };
beforeEach(() => mockSend.mockReset());

it('decodes the Node server gzip/base64 response as UTF-8 and forwards RENDER and signal', async () => {
  const body = '<p>知识库 🌍</p>'.repeat(500);
  const headers = { 'Content-Type': 'text/html' };
  const signal = new AbortController().signal;
  mockSend.mockResolvedValueOnce({ status: 200, headers, gzip: true, body: gzipSync(body).toString('base64') });
  await expect(remoteWikiRequest('desktop', request, signal)).resolves.toEqual({ status: 200, headers, body });
  expect(mockSend).toHaveBeenCalledWith('desktop', 'memeloop.wiki.request', request, { signal });
});

it('preserves errors returned by the server and rejects malformed transport data', async () => {
  const result = { status: 403, body: 'read-only', headers: {} };
  mockSend.mockResolvedValueOnce(result).mockResolvedValueOnce({ ...result, gzip: true, body: 'bad' }).mockResolvedValueOnce(null);
  await expect(remoteWikiRequest('desktop', request)).resolves.toEqual(result);
  await expect(remoteWikiRequest('desktop', request)).rejects.toThrow();
  await expect(remoteWikiRequest('desktop', request)).rejects.toThrow('invalid_wiki_response');
});

it('does not dial for canceled requests or return late replies', async () => {
  const controller = new AbortController();
  await expect(remoteWikiRequest('desktop', request, AbortSignal.abort())).rejects.toThrow();
  expect(mockSend).not.toHaveBeenCalled();
  mockSend.mockResolvedValueOnce({ status: 200, body: 'late', headers: {} });
  const response = remoteWikiRequest('desktop', request, controller.signal);
  controller.abort();
  await expect(response).rejects.toThrow();
});
