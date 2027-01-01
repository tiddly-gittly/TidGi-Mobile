import { type WikiWebRequest, type WikiWebResponse, wikiWebRpc } from '@memeloop/tiddlywiki/web';

// Android's injectedJavaScriptBeforeContentLoaded can race inline boot scripts.
// Put the transport in the document itself, before TiddlyWeb probes /status.
const bridge = String.raw`
(() => {
  const pending = new Map();
  let sequence = 0;
  const post = message => window.ReactNativeWebView.postMessage(JSON.stringify(message));
  window.__tidgiWikiReply = (id, result) => {
    const request = pending.get(id);
    if (request) request.finish(result, result ? 'load' : 'error');
  };
  class WikiXHR extends EventTarget {
    constructor() {
      super();
      this.readyState = 0;
      this.status = 0;
      this.responseText = '';
      this.response = null;
      this.headers = new Map();
      this.timeout = 0;
    }
    emit(name) {
      const event = new Event(name);
      this.dispatchEvent(event);
      if (this['on' + name]) this['on' + name](event);
    }
    change(state) {
      this.readyState = state;
      this.emit('readystatechange');
    }
    open(method, url, async = true) {
      if (async === false) throw new Error('Async Wiki requests only');
      this.abort();
      this.url = new URL(url, location.href);
      this.method = method.toUpperCase();
      this.requestedWith = '';
      this.headers.clear();
      this.status = 0;
      this.change(1);
    }
    setRequestHeader(name, value) {
      if (name.toLowerCase() === 'x-requested-with') this.requestedWith = value;
    }
    getResponseHeader(name) { return this.headers.get(name.toLowerCase()) ?? null; }
    getAllResponseHeaders() { return Array.from(this.headers, ([key, value]) => key + ': ' + value + '\r\n').join(''); }
    send(body) {
      const { url, method, requestedWith } = this;
      if (this.readyState !== 1 || this.id) throw new Error('Invalid Wiki request state');
      this.id = ++sequence;
      pending.set(this.id, this);
      if (url.origin !== location.origin || !['GET', 'PUT', 'DELETE'].includes(method) ||
          (method !== 'GET' && requestedWith !== 'TiddlyWiki')) {
        const id = this.id;
        return queueMicrotask(() => window.__tidgiWikiReply(id, null));
      }
      if (this.timeout > 0) this.timer = setTimeout(() => this.cancel('timeout'), this.timeout);
      post({ id: this.id, method, path: url.pathname + url.search, body: method === 'PUT' ? body : undefined, requestedWith });
    }
    abort() { this.cancel('abort'); }
    cancel(reason) {
      if (!this.id) return;
      post({ id: this.id, cancel: true });
      this.finish(null, reason);
    }
    finish(result, event) {
      clearTimeout(this.timer);
      pending.delete(this.id);
      this.id = 0;
      this.status = result ? result.status : 0;
      this.responseURL = this.url.href;
      this.responseText = result ? result.body : '';
      this.response = this.responseText;
      if (result) {
        for (const [key, value] of Object.entries(result.headers)) this.headers.set(key.toLowerCase(), String(value));
        this.change(2);
        this.change(3);
      }
      this.change(4);
      this.emit(event);
      this.emit('loadend');
    }
  }
  const states = { UNSENT: 0, OPENED: 1, HEADERS_RECEIVED: 2, LOADING: 3, DONE: 4 };
  Object.assign(WikiXHR, states);
  Object.assign(WikiXHR.prototype, states);
  window.XMLHttpRequest = WikiXHR;
  window.addEventListener('load', () => post({ booted: !!window.$tw?.boot }), { once: true });
})();`;

export function remoteWikiSource(html: string, pageId: string) {
  const baseUrl = `https://${pageId}.invalid/`;
  // A fresh origin isolates cookies/storage. No remote frames, scripts, forms or
  // native network requests; TiddlyWiki evaluates its own inline plugin modules.
  const policy = `default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'`;
  const injection = `<meta http-equiv="Content-Security-Policy" content="${policy}"><script>${bridge}</script>`;
  const head = /<head\b[^>]*>/i;
  return { baseUrl, html: head.test(html) ? html.replace(head, tag => tag + injection) : injection + html };
}

type WikiMessage = { booted: boolean } | { id: number; cancel: true } | { id: number; request: WikiWebRequest };

/** The document never chooses the RPC method, destination peer or workspace. */
export function readWikiMessage(data: string, workspaceId: string): WikiMessage | undefined {
  try {
    const message = JSON.parse(data) as Record<string, unknown>;
    if (typeof message.booted === 'boolean') return { booted: message.booted };
    const { id, method, path, body, requestedWith } = message;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return;
    if (message.cancel === true) return { id, cancel: true };
    if (typeof path !== 'string' || (method !== 'GET' && method !== 'PUT' && method !== 'DELETE')) return;
    if (method !== 'GET' && requestedWith !== 'TiddlyWiki') return;
    if (method === 'PUT' && typeof body !== 'string') return;
    const request: WikiWebRequest = { workspaceId, method, path, ...(method === 'PUT' && typeof body === 'string' && { body }) };
    wikiWebRpc.assertParameters(request);
    return { id, request };
  } catch {
    return;
  }
}

export function wikiReplyScript(id: number, response: WikiWebResponse | null) {
  return `window.__tidgiWikiReply(${id},${JSON.stringify(response)});true;`;
}
