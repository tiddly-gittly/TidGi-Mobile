import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { readWikiMessage, remoteWikiSource, wikiReplyScript } from '../remoteWikiBridge';

function browser() {
  const page = remoteWikiSource('<!doctype html><html><head><script>boot()</script></head></html>', 'session');
  expect(page.html.indexOf('window.XMLHttpRequest')).toBeLessThan(page.html.indexOf('boot()'));
  const messages: string[] = [];
  const location = new URL(page.baseUrl);
  const context = createContext({
    URL, location, document: { location }, EventTarget, Event, clearTimeout, setTimeout, queueMicrotask,
    addEventListener: jest.fn(), ReactNativeWebView: { postMessage: (data: string) => messages.push(data) },
  });
  const run = (script: string): unknown => runInContext(script, context);
  run('window = globalThis');
  run(/<script>([\s\S]*?)<\/script>/.exec(page.html)![1]);
  return { run, messages, receive: () => readWikiMessage(messages.shift()!, 'notes') };
}

it('runs the installed TiddlyWeb adaptor over the bridge, including real filter, ETag and bag handling', () => {
  const { run, receive } = browser();
  run(`
    exports = {};
    $tw = { browser: true, config: { preferences: { jsonSpaces: 0 } }, utils: {
      each: (obj, fn) => Object.keys(obj).forEach(key => fn(obj[key], key, obj)),
      Logger: class { log() {} }, decodeURIComponentSafe: decodeURIComponent,
      replaceString: (text, pattern, value) => text.replace(pattern, value)
    }};
  `);
  run(readFileSync(require.resolve('tiddlywiki/core/modules/utils/dom/http.js'), 'utf8'));
  run('$tw.utils.httpRequest = exports.httpRequest');
  run(readFileSync(require.resolve('tiddlywiki/plugins/tiddlywiki/tiddlyweb/tiddlywebadaptor.js'), 'utf8'));
  run(`
    const adaptor = new exports.adaptorClass({ wiki: { getTiddlerText: (_, fallback) => fallback } });
    const save = (...args) => { window.result = args; };
    adaptor.getStatus(save);
  `);
  expect(receive()).toEqual({ id: 1, request: { method: 'GET', path: '/status', workspaceId: 'notes' } });
  run(wikiReplyScript(1, { status: 200, headers: {}, body: '{"space":{"recipe":"default"},"username":"user"}' }));
  run('adaptor.getSkinnyTiddlers(save)');
  const list = receive();
  expect(list).toMatchObject({ id: 2, request: { method: 'GET' } });
  expect(list && 'request' in list && list.request.path).toMatch(/^\/recipes\/default\/tiddlers\.json\?filter=%5B/);
  run(wikiReplyScript(2, { status: 200, headers: {}, body: '[]' }));
  expect(run('result')).toEqual([null, []]);
  run(`adaptor.saveTiddler({ fields: { title: "a/中", text: "hi" }, getFieldString(key) { return this.fields[key]; } }, save)`);
  const put = receive();
  expect(put).toMatchObject({ id: 3, request: { method: 'PUT', path: '/recipes/default/tiddlers/a%2F%E4%B8%AD' } });
  expect(put && 'request' in put && put.request.body).toContain('"text":"hi"');
  run(wikiReplyScript(3, { status: 204, headers: { ETag: '"default/a%2F%E4%B8%AD/2:hash"' }, body: '' }));
  expect(run('result')).toEqual([null, { bag: 'default' }, '2']);
  run('adaptor.deleteTiddler("a/中", save, { tiddlerInfo: {adaptorInfo: result[1]} })');
  expect(receive()).toEqual({ id: 4, request: { workspaceId: 'notes', method: 'DELETE', path: '/bags/default/tiddlers/a%2F%E4%B8%AD' } });
  run(wikiReplyScript(4, { status: 204, headers: {}, body: '' }));
  expect(run('result')).toEqual([null, null]);
});

it('correlates out-of-order responses and aborts without reviving canceled requests', () => {
  const { run, receive } = browser();
  run(`const send = path => { const xhr = new XMLHttpRequest(); xhr.open('GET', path); xhr.send(); return xhr; };
    const a = send('/a'), b = send('/b?q=1#ignored'); a.abort()`);
  expect(receive()).toMatchObject({ id: 1 });
  expect(receive()).toMatchObject({ id: 2, request: { path: '/b?q=1' } });
  expect(receive()).toEqual({ id: 1, cancel: true });
  const reply = { status: 404, headers: {}, body: `");window.leaked=true;//` };
  run(wikiReplyScript(2, reply));
  run(wikiReplyScript(1, reply));
  expect(run('[a.status,b.status,b.responseText,window.leaked]')).toEqual([0, 404, reply.body, undefined]);
});

it('never forwards foreign origins, forged destinations, unmarked writes or renderer RPCs', async () => {
  const { run, messages } = browser();
  run(`const xhr = new XMLHttpRequest(); xhr.open('GET','https://elsewhere.invalid/status'); xhr.send()`);
  await Promise.resolve();
  expect(run('xhr.status')).toBe(0);
  expect(messages).toEqual([]);
  for (const input of [{ method: 'RENDER' }, { method: 'DELETE' }, { method: 'PUT', body: '{}' }, { path: '//other/a' }, { path: '/\\other' }]) {
    expect(readWikiMessage(JSON.stringify({ id: 1, path: '/', method: 'GET', ...input }), 'notes')).toBeUndefined();
  }
  expect(readWikiMessage('{"id":1,"method":"GET","path":"/","peerId":"evil","workspaceId":"other"}', 'notes'))
    .toEqual({ id: 1, request: { method: 'GET', path: '/', workspaceId: 'notes' } });
});
