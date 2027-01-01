import { randomUUID } from 'expo-crypto';

const channel = 'tidgi-local-wiki:';
const viewers = new Set<LocalWikiBridge>();
interface LazyHost {
  id: string;
  start: () => void;
}
const lazy = new Set<LazyHost>();
const listeners = new Set<{ id: string; notify: () => void }>();
const pending = new Map<number, {
  id: string;
  host?: LazyHost;
  owner?: LocalWikiBridge;
  send: (viewer: LocalWikiBridge) => void;
  finish: (html?: string, error?: Error) => void;
}>();
let sequence = 0;

export function registerLazyWiki(id: string, start: () => void) {
  const host = { id, start };
  lazy.add(host);
  return () => {
    lazy.delete(host);
    for (const request of pending.values()) {
      if (request.host === host && !request.owner) request.finish(undefined, new Error('WIKI_CLOSED'));
    }
  };
}

export function subscribeWikiReady(id: string, notify: () => void) {
  const entry = { id, notify };
  listeners.add(entry);
  return () => { listeners.delete(entry); };
}

export async function renderInLocalWiki(id: string, text: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const matches = [...viewers].filter(view => view.id === id);
  const viewer = matches.find(view => view.ready) ?? matches.at(-1);
  const host = [...lazy].reverse().find(item => item.id === id);
  if (!viewer && !host) throw new Error('WIKI_NOT_RUNNING');
  return await new Promise<string>((resolve, reject) => {
    const key = ++sequence;
    const abort = () => {
      const fallback = new Error('Wiki render aborted');
      fallback.name = 'AbortError';
      finish(undefined, signal?.reason instanceof Error ? signal.reason : fallback);
    };
    const timer = setTimeout(() => { finish(undefined, new Error('WIKI_RENDER_TIMEOUT')); }, 120_000);
    function finish(html?: string, error?: Error) {
      if (!pending.delete(key)) return;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (typeof html === 'string') resolve(html);
      else reject(error ?? new Error('WIKI_RENDER_FAILED'));
    }
    const send = (target: LocalWikiBridge) => {
      try {
        target.render(key, text);
      } catch {
        finish(undefined, new Error('WIKI_NOT_RUNNING'));
      }
    };
    pending.set(key, { id, owner: viewer, host, send, finish });
    signal?.addEventListener('abort', abort, { once: true });
    if (viewer?.ready) send(viewer);
    else if (!viewer) host?.start();
  });
}

/** One bridge per actual WebView lifetime, not per message or per workspace name. */
export class LocalWikiBridge {
  readonly token = randomUUID();
  ready = false;

  constructor(readonly id: string, private readonly inject: (script: string) => void) {}

  mount() {
    viewers.add(this);
    for (const request of pending.values()) {
      if (request.id === this.id && !request.owner) request.owner = this;
    }
    return () => {
      viewers.delete(this);
      this.ready = false;
      for (const request of pending.values()) {
        if (request.owner === this) request.finish(undefined, new Error('WIKI_CLOSED'));
      }
    };
  }

  // Install only in the local document. onLoadEnd alone is not TW readiness:
  // the folder viewer first loads a placeholder, then streams the actual wiki.
  initScript(file?: string) {
    const guard = file
      ? `location.href.split('#')[0] === new URL(${JSON.stringify(file)}).href`
      : `window.meta?.().workspaceID === ${JSON.stringify(this.id)} && (location.protocol === 'file:' || location.origin === 'http://localhost:5212' || location.href.startsWith('about:blank'))`;
    return `(() => {
      if (!(${guard})) return;
      const token = ${JSON.stringify(this.token)};
      const post = result => window.ReactNativeWebView.postMessage(${JSON.stringify(channel)} + JSON.stringify({token, ...result}));
      let attempts = 0;
      function boot() {
        const tw = window.$tw;
        if (!tw?.rootWidget || typeof tw.wiki?.renderText !== 'function') {
          if (++attempts < 1200) setTimeout(boot, 100);
          return;
        }
        window[token] = (key, text) => {
          try {
            post({key, html: tw.wiki.renderText('text/html', 'text/vnd.tiddlywiki', text)});
          } catch { post({key}); }
        };
        post({ready: true});
      }
      boot();
    })(); true;`;
  }

  render(key: number, text: string) {
    this.inject(`window[${JSON.stringify(this.token)}]?.(${key}, ${JSON.stringify(text)}); true;`);
  }

  onMessage = (data: string) => {
    if (!data.startsWith(channel)) return false;
    if (!viewers.has(this)) return true;
    let message: { token?: string; ready?: boolean; key?: number; html?: string } | null;
    try {
      message = JSON.parse(data.slice(channel.length)) as typeof message;
    } catch {
      return true;
    }
    if (message?.token !== this.token) return true;
    if (message.ready === true && !this.ready) {
      this.ready = true;
      for (const request of pending.values()) {
        if (request.owner === this) request.send(this);
      }
      for (const entry of listeners) {
        if (entry.id === this.id) entry.notify();
      }
    } else if (typeof message.key === 'number') {
      const request = pending.get(message.key);
      if (request?.owner === this) request.finish(message.html);
    }
    return true;
  };
}
