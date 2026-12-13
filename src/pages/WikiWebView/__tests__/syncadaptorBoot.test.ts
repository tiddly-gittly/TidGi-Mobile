import { readFileSync } from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { ModuleKind, transpileModule } from 'typescript';

interface TestSyncer {
  getSyncedTiddlers: (source?: unknown) => string[];
  processTaskQueue: () => void;
  readTiddlerInfo: () => void;
}

function fixture(packaged: boolean) {
  const selection = jest.fn(function(this: TestSyncer, source?: unknown) {
    expect(this).toBe(syncer);
    expect(source).toBe('qa-source');
    return ['LAN验收-双向编辑'];
  });
  const queue = jest.fn(function(this: TestSyncer) {
    expect(this).toBe(syncer);
  });
  const syncer: TestSyncer = {
    getSyncedTiddlers: selection,
    processTaskQueue: queue,
    readTiddlerInfo: jest.fn(() => syncer.getSyncedTiddlers('qa-source')),
  };
  const moduleExports: { adaptorClass?: new(options: unknown) => { getStatus: () => Promise<void> } } = {};
  const source = readFileSync(path.resolve(__dirname, '../../../../plugins/src/expo-file-system-syncadaptor/file-system-syncadaptor.ts'), 'utf8');
  const asset = JSON.parse(readFileSync(path.resolve(__dirname, '../../../../assets/plugins/syncadaptor.html'), 'utf8')) as { text: string };
  const plugin = JSON.parse(asset.text) as { tiddlers: Record<string, { text: string }> };
  const packagedSource = plugin.tiddlers['$:/plugins/linonetwo/expo-file-system-syncadaptor/file-system-syncadaptor.js'].text;
  runInNewContext(packaged ? packagedSource : transpileModule(source, { compilerOptions: { module: ModuleKind.CommonJS } }).outputText, {
    exports: moduleExports,
    require,
    setTimeout,
    console,
    document: {},
    window: {
      isInTidGi: true,
      meta: () => ({ workspaceID: 'qa-workspace' }),
      service: { wikiStorageService: { getStatus: () => Promise.resolve({ username: 'qa' }) } },
    },
    $tw: {
      browser: true,
      syncer,
      utils: {
        Logger: class {
          log() {}
          alert() {}
        },
        parseStringArray: () => [],
      },
    },
  });
  if (!moduleExports.adaptorClass) throw new Error('Syncadaptor did not load');
  const adaptor = new moduleExports.adaptorClass({ wiki: { getTiddlerText: () => '' } });
  return { adaptor, syncer, selection, queue };
}

describe('mobile syncadaptor boot suppression', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it.each([false, true])('restores methods after boot without recursion (packaged=%s)', async (packaged) => {
    const { adaptor, syncer, selection, queue } = fixture(packaged);
    await adaptor.getStatus();
    await adaptor.getStatus();
    expect(syncer.getSyncedTiddlers('qa-source')).toEqual([]);
    syncer.processTaskQueue();
    expect(selection).not.toHaveBeenCalled();
    expect(queue).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(1);

    jest.advanceTimersByTime(10_000);
    expect(syncer.readTiddlerInfo).toHaveBeenCalledTimes(1);
    expect(selection).toHaveBeenCalledTimes(1);
    expect(queue).toHaveBeenCalledTimes(1);
    expect(syncer.getSyncedTiddlers('qa-source')).toEqual(['LAN验收-双向编辑']);
    syncer.processTaskQueue();
    expect(selection).toHaveBeenCalledTimes(2);
    expect(queue).toHaveBeenCalledTimes(2);
    await adaptor.getStatus();
    expect(jest.getTimerCount()).toBe(0);
  });
});
