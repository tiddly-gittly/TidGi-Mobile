/// <reference types="jest" />

import type { IWikiWorkspace } from '../../../store/workspace';
import { wikiAccess } from '../wikiAccess';

type MockFileRecord = {
  content: string;
  encoding: 'base64' | 'utf8';
  kind: 'file';
};

type MockDirectoryRecord = {
  kind: 'directory';
};

type MockFileSystemRecord = MockDirectoryRecord | MockFileRecord;

type MockWriteBlock = {
  markHit: () => void;
  release: () => void;
  releasePromise: Promise<void>;
  waitForHit: () => Promise<void>;
};

const mockToPlainPath = (path: string): string => {
  const withoutScheme = path.startsWith('file://') ? path.slice('file://'.length) : path;
  return withoutScheme.replace(/\\/g, '/');
};

const mockNormalizePath = (path: string): string => {
  const plainPath = mockToPlainPath(path);
  if (plainPath === '/') return plainPath;
  return plainPath.replace(/\/+$|(?<!:)\/+(?=\/)/g, '');
};

const mockParentPath = (path: string): string | undefined => {
  const normalizedPath = mockNormalizePath(path);
  const separatorIndex = normalizedPath.lastIndexOf('/');
  if (separatorIndex <= 0) return undefined;
  return normalizedPath.slice(0, separatorIndex);
};

const mockBaseName = (path: string): string => mockNormalizePath(path).split('/').pop() ?? '';

const mockToFileUri = (path: string): string => `file://${mockNormalizePath(path)}`;

const mockJoinPath = (...parts: Array<string | { uri?: string }>): string => {
  const rawParts = parts.map((part) => typeof part === 'string' ? part : part.uri ?? '');
  const firstPart = rawParts[0] ?? '';
  const restParts = rawParts.slice(1);
  return [firstPart.replace(/\/+$/, ''), ...restParts.map((part) => part.replace(/^\/+|\/+$/g, ''))]
    .filter((part) => part.length > 0)
    .join('/');
};

const mockFileSystem = (() => {
  const records = new Map<string, MockFileSystemRecord>();
  const deletedPaths: string[] = [];
  const writeBlocks = new Map<string, MockWriteBlock>();

  const ensureDirectorySync = (path: string): void => {
    const normalizedPath = mockNormalizePath(path);
    const segments = normalizedPath.split('/').filter(Boolean);
    let currentPath = normalizedPath.startsWith('/') ? '' : '';
    for (const segment of segments) {
      currentPath = `${currentPath}/${segment}`;
      records.set(currentPath, { kind: 'directory' });
    }
  };

  const ensureParentDirectorySync = (path: string): void => {
    const parentPath = mockParentPath(path);
    if (parentPath !== undefined) {
      ensureDirectorySync(parentPath);
    }
  };

  const maybeBlockWrite = async (path: string): Promise<void> => {
    const normalizedPath = mockNormalizePath(path);
    const block = writeBlocks.get(normalizedPath);
    if (block === undefined) return;
    block.markHit();
    await block.releasePromise;
    if (writeBlocks.get(normalizedPath) === block) {
      writeBlocks.delete(normalizedPath);
    }
  };

  const writeFileSync = (path: string, content: string, encoding: 'base64' | 'utf8' = 'utf8'): void => {
    const normalizedPath = mockNormalizePath(path);
    ensureParentDirectorySync(normalizedPath);
    records.set(normalizedPath, { content, encoding, kind: 'file' });
  };

  const readFileSync = (path: string): string => {
    const normalizedPath = mockNormalizePath(path);
    const record = records.get(normalizedPath);
    if (record?.kind !== 'file') {
      throw new Error(`ENOENT: ${normalizedPath}`);
    }
    return record.content;
  };

  const existsSync = (path: string): boolean => records.has(mockNormalizePath(path));

  const isDirectorySync = (path: string): boolean => records.get(mockNormalizePath(path))?.kind === 'directory';

  const deletePathSync = (path: string): void => {
    const normalizedPath = mockNormalizePath(path);
    const record = records.get(normalizedPath);
    if (record === undefined) return;
    deletedPaths.push(normalizedPath);
    if (record.kind === 'directory') {
      for (const key of Array.from(records.keys())) {
        if (key === normalizedPath || key.startsWith(`${normalizedPath}/`)) {
          records.delete(key);
        }
      }
      return;
    }
    records.delete(normalizedPath);
  };

  const listNamesSync = (path: string): string[] => {
    const normalizedPath = mockNormalizePath(path);
    const names = new Set<string>();
    for (const key of records.keys()) {
      if (key === normalizedPath || !key.startsWith(`${normalizedPath}/`)) continue;
      const relativePath = key.slice(normalizedPath.length + 1);
      const firstSegment = relativePath.split('/')[0];
      if (firstSegment.length > 0) {
        names.add(firstSegment);
      }
    }
    return Array.from(names).sort();
  };

  const listRelativeFilesSync = (path: string): string[] => {
    const normalizedPath = mockNormalizePath(path);
    const relativeFiles: string[] = [];
    for (const [key, record] of records) {
      if (record.kind !== 'file' || !key.startsWith(`${normalizedPath}/`)) continue;
      relativeFiles.push(key.slice(normalizedPath.length + 1));
    }
    return relativeFiles.sort();
  };

  const parseTitle = (path: string): string | undefined => {
    const content = readFileSync(path);
    const headerText = content.split(/\r?\n\r?\n/)[0];
    const match = /^title:\s*(.+)$/m.exec(headerText);
    return match?.[1]?.trim();
  };

  return {
    blockNextWrite(path: string): { release: () => void; waitForHit: () => Promise<void> } {
      const normalizedPath = mockNormalizePath(path);
      let release!: () => void;
      let markHit!: () => void;
      const releasePromise = new Promise<void>((resolve) => {
        release = resolve;
      });
      const hitPromise = new Promise<void>((resolve) => {
        markHit = resolve;
      });
      writeBlocks.set(normalizedPath, {
        markHit,
        release: () => {
          release();
          writeBlocks.delete(normalizedPath);
        },
        releasePromise,
        waitForHit: () => hitPromise,
      });
      const block = writeBlocks.get(normalizedPath);
      if (block === undefined) {
        throw new Error(`failed to block ${normalizedPath}`);
      }
      return {
        release: block.release,
        waitForHit: block.waitForHit,
      };
    },
    deletedPaths,
    existsSync,
    getInfo(path: string): { exists: boolean; isDirectory: boolean } {
      const normalizedPath = mockNormalizePath(path);
      const record = records.get(normalizedPath);
      return { exists: record !== undefined, isDirectory: record?.kind === 'directory' };
    },
    listNamesSync,
    listRelativeFilesSync,
    mkdirSync: ensureDirectorySync,
    readFileSync,
    reset(): void {
      records.clear();
      deletedPaths.length = 0;
      writeBlocks.clear();
    },
    rmdirSync(path: string): void {
      const normalizedPath = mockNormalizePath(path);
      if (listNamesSync(normalizedPath).length > 0) return;
      deletePathSync(normalizedPath);
    },
    async writeFile(path: string, content: string, encoding: 'base64' | 'utf8' = 'utf8'): Promise<void> {
      await maybeBlockWrite(path);
      writeFileSync(path, content, encoding);
    },
    writeFileSync,
    deletePathSync,
    parseTitle,
    isDirectorySync,
  };
})();

const mockExternalStorage = {
  batchParseTidFiles: jest.fn((filePaths: string[]) =>
    Promise.resolve(JSON.stringify(filePaths.flatMap((filePath) => {
      if (filePath.endsWith('.json')) {
        const document: unknown = JSON.parse(mockFileSystem.readFileSync(filePath));
        if (Array.isArray(document)) return document as unknown[];
        if (document !== null && typeof document === 'object' && 'title' in document) return [document];
      }
      return [{ title: mockFileSystem.parseTitle(filePath) }];
    })))
  ),
  deleteFile: jest.fn((path: string) => {
    mockFileSystem.deletePathSync(path);
    return Promise.resolve();
  }),
  exists: jest.fn((path: string) => Promise.resolve(mockFileSystem.existsSync(path))),
  getInfo: jest.fn((path: string) => Promise.resolve(mockFileSystem.getInfo(path))),
  gitStatus: jest.fn(() => Promise.resolve('[]')),
  mkdir: jest.fn((path: string) => {
    mockFileSystem.mkdirSync(path);
    return Promise.resolve();
  }),
  readDir: jest.fn((path: string) => Promise.resolve(mockFileSystem.listNamesSync(path))),
  readDirRecursive: jest.fn((path: string) => Promise.resolve(mockFileSystem.listRelativeFilesSync(path))),
  readFileBase64: jest.fn((path: string) => Promise.resolve(mockFileSystem.readFileSync(path))),
  readFileUtf8: jest.fn((path: string) => Promise.resolve(mockFileSystem.readFileSync(path))),
  rmdir: jest.fn((path: string) => {
    mockFileSystem.rmdirSync(path);
    return Promise.resolve();
  }),
  writeFileBase64: jest.fn(async (path: string, content: string) => mockFileSystem.writeFile(path, content, 'base64')),
  writeFileUtf8: jest.fn(async (path: string, content: string) => mockFileSystem.writeFile(path, content, 'utf8')),
};

class MockFile {
  readonly uri: string;

  constructor(...parts: Array<string | { uri?: string }>) {
    this.uri = mockToFileUri(mockJoinPath(...parts));
  }

  get exists(): boolean {
    return mockFileSystem.existsSync(this.uri);
  }

  get name(): string {
    return mockBaseName(this.uri);
  }

  base64(): string {
    return mockFileSystem.readFileSync(this.uri);
  }

  delete(): void {
    mockFileSystem.deletePathSync(this.uri);
  }

  text(): string {
    return mockFileSystem.readFileSync(this.uri);
  }

  write(content: string, options?: { encoding?: string }): void {
    mockFileSystem.writeFileSync(this.uri, content, options?.encoding === 'base64' ? 'base64' : 'utf8');
  }
}

class MockDirectory {
  readonly uri: string;

  constructor(...parts: Array<string | { uri?: string }>) {
    this.uri = mockToFileUri(mockJoinPath(...parts));
  }

  get exists(): boolean {
    return mockFileSystem.existsSync(this.uri);
  }

  get name(): string {
    return mockBaseName(this.uri);
  }

  create(): void {
    mockFileSystem.mkdirSync(this.uri);
  }

  delete(): void {
    mockFileSystem.rmdirSync(this.uri);
  }

  list(): Array<MockDirectory | MockFile> {
    return mockFileSystem.listNamesSync(this.uri).map((name) => {
      const childPath = `${mockNormalizePath(this.uri)}/${name}`;
      return mockFileSystem.isDirectorySync(childPath) ? new MockDirectory(childPath) : new MockFile(childPath);
    });
  }
}

let mockWorkspaces: IWikiWorkspace[] = [];

jest.mock('expo-tiddlywiki-filesystem-android-external-storage', () => ({
  ExternalStorage: mockExternalStorage,
  toPlainPath: mockToPlainPath,
}));

jest.mock('expo-file-system', () => ({
  Directory: MockDirectory,
  File: MockFile,
  Paths: {
    cache: { uri: 'file:///mock/cache/' },
    document: { uri: 'file:///mock/document/' },
  },
}));

jest.mock('react-native', () => ({
  Platform: {
    OS: 'android',
    select: (options: Record<string, unknown>) => options.android ?? options.default,
  },
}));

jest.mock('../../../store/config', () => ({
  useConfigStore: {
    getState: () => ({ userName: 'tester' }),
  },
}));

jest.mock('../../../store/workspace', () => ({
  useWorkspaceStore: {
    getState: () => ({ workspaces: mockWorkspaces }),
  },
}));

jest.mock('../../AnalyticsService', () => ({
  trackNewUserTiddlerCreated: jest.fn(),
}));

const mockGitDiffChangedFiles = jest.fn<Promise<Array<{ path: string; type: string }>>, []>(() => Promise.resolve([]));
jest.mock('../../GitService', () => ({
  gitDiffChangedFiles: mockGitDiffChangedFiles,
}));

jest.mock('../../LoggerService', () => ({
  logFor: jest.fn(() => ({
    error: jest.fn(),
    log: jest.fn(),
    warn: jest.fn(),
  })),
}));

jest.mock('../tidgiConfigManager', () => ({
  readTidgiConfig: jest.fn(() =>
    Promise.resolve({
      fileSystemPathFilter: null,
      fileSystemPathFilterEnable: false,
      includeTagTree: false,
      name: 'Main Wiki',
      tagNames: [],
    })
  ),
}));

const { FileSystemWikiStorageService } = jest.requireActual<typeof import('../FileSystemWikiStorageService')>('../FileSystemWikiStorageService');
const { WikiStorageServiceRegistry } = jest.requireActual<typeof import('../registry')>('../registry');

type FileSystemWikiStorageServiceInstance = InstanceType<typeof FileSystemWikiStorageService>;

const createWorkspace = (wikiFolderLocation = '/storage/emulated/0/TidGi/main'): IWikiWorkspace => ({
  id: 'main',
  name: 'Main Wiki',
  syncedServers: [],
  type: 'wiki',
  wikiFolderLocation,
});

const createIndexedService = async (workspace: IWikiWorkspace): Promise<FileSystemWikiStorageServiceInstance> => {
  const service = new FileSystemWikiStorageService(workspace);
  await service.indexReady;
  return service;
};

describe('FileSystemWikiStorageService storage safety', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFileSystem.reset();
  });

  it('waits for checkout and invalidates every existing service for the same workspace', async () => {
    const workspace = createWorkspace();
    mockWorkspaces = [workspace];
    const path = `${workspace.wikiFolderLocation}/tiddlers/Note.tid`;
    mockFileSystem.writeFileSync(path, 'title: Before\n\nold');
    const first = await createIndexedService(workspace);
    const registry = new WikiStorageServiceRegistry();
    const second = await registry.getReady(workspace);
    const finish = Promise.withResolvers<boolean>();
    const checkout = wikiAccess(workspace.id).applyWhileClosed(() => finish.promise, changed => changed);
    const ready = jest.fn();
    const reads = Promise.all([first.indexReady, registry.getReady(workspace), second.loadTiddlerText('After')]);
    const waiting = first.indexReady.then(ready);
    await new Promise(resolve => setImmediate(resolve));
    expect(ready).not.toHaveBeenCalled();
    expect(first.getTrackedTiddlerFilePath('Before')).toBeUndefined();
    expect(second.searchTiddlerTitles('')).toEqual([]);
    mockFileSystem.writeFileSync(path, 'title: After\n\nnew');
    finish.resolve(true);
    await Promise.all([checkout, waiting]);
    const [, current, body] = await reads;
    expect(current).toBe(second);
    expect(body).toBe('new');
    expect(first.searchTiddlerTitles('')).toEqual(['After']);
    expect(second.searchTiddlerTitles('')).toEqual(['After']);
    expect(mockExternalStorage.readDirRecursive).toHaveBeenCalledTimes(4);
  });

  it('does not hand out a service replaced during checkout', async () => {
    const workspace = createWorkspace();
    mockWorkspaces = [workspace];
    const registry = new WikiStorageServiceRegistry();
    const previous = await registry.getReady(workspace);
    const finish = Promise.withResolvers<boolean>();
    const checkout = wikiAccess(workspace.id).applyWhileClosed(() => finish.promise, changed => changed);
    const stale = registry.getReady(workspace);
    const moved = createWorkspace('/storage/emulated/0/TidGi/moved');
    mockWorkspaces = [moved];
    const current = registry.getReady(moved);
    finish.resolve(true);
    await expect(stale).rejects.toThrow('wiki_storage_replaced');
    await checkout;
    expect((await current).getWorkspace()).toBe(moved);
    await expect(previous.indexReady).rejects.toThrow('wiki_storage_replaced');
    await expect(previous.saveTiddler('Stale', { title: 'Stale', text: 'old' })).rejects.toThrow('wiki_storage_replaced');
    expect(mockExternalStorage.writeFileUtf8).not.toHaveBeenCalled();
  });

  it('invalidates a warm index in place and rebuilds it once for the next reader, including JSON members and chat bindings', async () => {
    const workspace = createWorkspace();
    mockWorkspaces = [workspace];
    const registry = new WikiStorageServiceRegistry();
    const folder = `${workspace.wikiFolderLocation}/tiddlers`;
    const container = `${folder}/notes.json`;
    mockFileSystem.writeFileSync(container, JSON.stringify([{ title: 'Deleted', 'memeloop-relatedChats': 'old' }, { title: 'Renamed' }]));
    const service = await registry.getReady(workspace);
    expect(service.getConversationBindings('old')).toEqual([{ title: 'Deleted', isDefault: true }]);
    const access = wikiAccess(workspace.id);
    await access.applyWhileClosed(() => {
      mockFileSystem.deletePathSync(container);
      mockFileSystem.writeFileSync(`${folder}/New.tid`, 'title: New\n\nnew note');
      mockFileSystem.writeFileSync(
        `${folder}/moved.json`,
        JSON.stringify([
          { title: 'Renamed', text: 'moved', 'memeloop-relatedChats': 'new' },
          { title: 'Sibling', text: 'keep' },
        ]),
      );
      return Promise.resolve(true);
    }, changed => changed);
    expect(service.getTrackedTiddlerFilePath('Deleted')).toBeUndefined();
    expect(service.getConversationBindings('old')).toEqual([]);
    expect(mockExternalStorage.readDirRecursive).toHaveBeenCalledTimes(1);
    const [ready, text] = await Promise.all([registry.getReady(workspace), service.loadTiddlerText('Renamed')]);
    expect(ready).toBe(service);
    expect(text).toBe('moved');
    expect(ready.searchTiddlerTitles('')).toEqual(['New', 'Renamed', 'Sibling']);
    expect(ready.getTrackedTiddlerFilePath('Renamed')).toBe(`${folder}/moved.json`);
    expect(ready.getConversationBindings('new')).toEqual([{ title: 'Renamed', isDefault: true }]);
    await expect(ready.loadTiddlerText('New')).resolves.toBe('new note');
    expect(mockExternalStorage.readDirRecursive).toHaveBeenCalledTimes(2);
  });

  it('waits for a slow save and makes a later write use the post-checkout container', async () => {
    const workspace = createWorkspace();
    mockWorkspaces = [workspace];
    const folder = `${workspace.wikiFolderLocation}/tiddlers`;
    const oldPath = `${folder}/old.json`;
    const newPath = `${folder}/new.json`;
    mockFileSystem.writeFileSync(oldPath, JSON.stringify([{ title: 'Note', text: 'old' }]));
    const service = await createIndexedService(workspace);
    const blocked = mockFileSystem.blockNextWrite(oldPath);
    const saving = service.saveTiddler('Note', { title: 'Note', text: 'first' });
    await blocked.waitForHit();
    const started = Promise.withResolvers<undefined>();
    const finish = Promise.withResolvers<undefined>();
    const checkout = wikiAccess(workspace.id).applyWhileClosed(async () => {
      started.resolve(undefined);
      expect(mockFileSystem.readFileSync(oldPath)).toContain('first');
      await finish.promise;
      mockFileSystem.deletePathSync(oldPath);
      mockFileSystem.writeFileSync(newPath, JSON.stringify([{ title: 'Note', text: 'remote' }, { title: 'Sibling' }]));
      return true;
    }, changed => changed);
    const later = service.updateRelatedChats('Note', 'chat', 'add');
    blocked.release();
    await saving;
    await started.promise;
    expect(mockFileSystem.readFileSync(oldPath)).not.toContain('chat');
    finish.resolve(undefined);
    await Promise.all([checkout, later]);
    expect(mockFileSystem.existsSync(oldPath)).toBe(false);
    expect(JSON.parse(mockFileSystem.readFileSync(newPath))).toEqual([
      { title: 'Note', text: 'remote', 'memeloop-relatedChats': 'chat' },
      { title: 'Sibling' },
    ]);
  });

  it('retains a valid index for no-ops but invalidates it on an ambiguous native failure', async () => {
    const workspace = createWorkspace();
    mockWorkspaces = [workspace];
    const path = `${workspace.wikiFolderLocation}/tiddlers/Note.tid`;
    mockFileSystem.writeFileSync(path, 'title: Before\n\nold');
    const service = await createIndexedService(workspace);
    const access = wikiAccess(workspace.id);
    await access.applyWhileClosed(() => Promise.resolve(false), changed => changed);
    await service.indexReady;
    expect(service.getTrackedTiddlerFilePath('Before')).toBe(path);
    expect(mockExternalStorage.readDirRecursive).toHaveBeenCalledTimes(1);
    await expect(access.applyWhileClosed(() => {
      mockFileSystem.writeFileSync(path, 'title: After\n\nnew');
      return Promise.reject(new Error('tracking failed'));
    }, () => false)).rejects.toThrow('tracking failed');
    expect(access.pendingCheckout).toBeUndefined();
    await service.indexReady;
    expect(service.getTrackedTiddlerFilePath('Before')).toBeUndefined();
    expect(service.getTrackedTiddlerFilePath('After')).toBe(path);
    expect(mockExternalStorage.readDirRecursive).toHaveBeenCalledTimes(2);
  });

  it('does not delete a system tiddler when deleteTiddler receives a filepath owned by another title', async () => {
    const workspace = createWorkspace();
    mockWorkspaces = [workspace];
    const userPath = `${workspace.wikiFolderLocation}/tiddlers/User.tid`;
    const systemPath = `${workspace.wikiFolderLocation}/tiddlers/system/$_plugins_test_A.tid`;
    mockFileSystem.writeFileSync(userPath, 'title: User\n\nuser text');
    mockFileSystem.writeFileSync(systemPath, 'title: $:/plugins/test/A\n\nsystem text');
    const service = await createIndexedService(workspace);

    await service.deleteTiddler('User', systemPath);

    expect(mockFileSystem.existsSync(systemPath)).toBe(true);
    expect(mockFileSystem.existsSync(userPath)).toBe(false);
  });

  it('serializes concurrent saves so an earlier slow type change cannot erase a later save', async () => {
    const workspace = createWorkspace();
    mockWorkspaces = [workspace];
    const tidPath = `${workspace.wikiFolderLocation}/tiddlers/Race.tid`;
    const markdownPath = `${workspace.wikiFolderLocation}/tiddlers/Race.md`;
    mockFileSystem.writeFileSync(tidPath, 'title: Race\n\noriginal');
    const service = await createIndexedService(workspace);
    const blockedMarkdownWrite = mockFileSystem.blockNextWrite(markdownPath);

    const firstSave = service.saveTiddler('Race', {
      text: 'first markdown body',
      title: 'Race',
      type: 'text/markdown',
    });
    await blockedMarkdownWrite.waitForHit();

    const secondSave = service.saveTiddler('Race', {
      text: 'second tid body',
      title: 'Race',
      type: 'text/vnd.tiddlywiki',
    });
    blockedMarkdownWrite.release();
    await Promise.all([firstSave, secondSave]);

    expect(service.getTrackedTiddlerFilePath('Race')).toBe(tidPath);
    expect(mockFileSystem.existsSync(tidPath)).toBe(true);
    expect(mockFileSystem.readFileSync(tidPath)).toContain('second tid body');
    expect(mockFileSystem.existsSync(markdownPath)).toBe(false);
  });

  it('does not delete existing system files when saving a new user tiddler', async () => {
    const workspace = createWorkspace();
    mockWorkspaces = [workspace];
    const systemPath = `${workspace.wikiFolderLocation}/tiddlers/system/$_plugins_test_B.tid`;
    mockFileSystem.writeFileSync(systemPath, 'title: $:/plugins/test/B\n\nsystem text');
    const service = await createIndexedService(workspace);

    await service.saveTiddler('一直试一直爽，爽爽爽', {
      text: 'new user note',
      title: '一直试一直爽，爽爽爽',
      type: 'text/vnd.tiddlywiki',
    });

    expect(mockFileSystem.existsSync(systemPath)).toBe(true);
    expect(mockFileSystem.deletedPaths).not.toContain(mockNormalizePath(systemPath));
  });

  it('uses the ExternalStorage native binary API for base64 body tiddlers on external storage', async () => {
    const workspace = createWorkspace();
    mockWorkspaces = [workspace];
    const service = await createIndexedService(workspace);
    const pngPath = `${workspace.wikiFolderLocation}/tiddlers/Images_Logo.png`;
    const pngBase64 = 'iVBORw0KGgo=';

    await service.saveTiddler('Images/Logo', {
      text: pngBase64,
      title: 'Images/Logo',
      type: 'image/png',
    });

    expect(mockExternalStorage.writeFileBase64).toHaveBeenCalledWith(pngPath, pngBase64);
    await expect(service.loadTiddlerText('Images/Logo')).resolves.toBe(pngBase64);
    expect(mockExternalStorage.readFileBase64).toHaveBeenCalledWith(pngPath);
  });

  it('correctly maps titles to files when batchParseTidFiles returns out-of-order results', async () => {
    // Regression test for the Android parallelStream() ordering bug.
    //
    // The native Kotlin batchParseTidFiles used parallelStream() which does
    // NOT guarantee result order. If results return [B, A] for input [A, B],
    // the JS index builder must use _filepath (authoritative, tagged inside
    // each result by the native parser) instead of batch[index] (order-dependent).
    //
    // Without this fix, tiddlers[i].title would map to batch[i] which could
    // be a completely different tiddler's file, causing the "saving a new
    // user tiddler deletes a system plugin" bug.
    //
    // Note: We cannot run Kotlin tests in this JS test suite, but we simulate
    // the exact ordering bug by making the mock return results in reverse order
    // while relying on _filepath for correct mapping.
    const workspace = createWorkspace();
    mockWorkspaces = [workspace];
    const userPath = `${workspace.wikiFolderLocation}/tiddlers/User.tid`;
    const pluginPath = `${workspace.wikiFolderLocation}/tiddlers/system/$_plugins_test_B.tid`;
    mockFileSystem.writeFileSync(userPath, 'title: User\n\nuser content');
    mockFileSystem.writeFileSync(pluginPath, 'title: $:/plugins/test/B\n\nplugin content');

    const sortedPaths = [pluginPath, userPath].sort();
    mockExternalStorage.batchParseTidFiles.mockImplementationOnce(() =>
      Promise.resolve(JSON.stringify(
        // Return results in REVERSE order — simulating parallelStream() race
        [...sortedPaths].reverse().map((path) => ({
          _filepath: path,
          title: mockFileSystem.parseTitle(path),
        })),
      ))
    );
    mockExternalStorage.readDirRecursive.mockResolvedValueOnce(sortedPaths.map(
      (p) => p.slice(`${workspace.wikiFolderLocation}/tiddlers/`.length),
    ));

    const service = await createIndexedService(workspace);

    // Both titles must map to their CORRECT files despite the reversed order.
    expect(service.getTrackedTiddlerFilePath('$:/plugins/test/B')).toBe(pluginPath);
    expect(service.getTrackedTiddlerFilePath('User')).toBe(userPath);
  });

  it('normalizes a native file URI before indexing a batch result', async () => {
    const workspace = createWorkspace();
    mockWorkspaces = [workspace];
    const userPath = `${workspace.wikiFolderLocation}/tiddlers/Uri_User.tid`;
    mockFileSystem.writeFileSync(userPath, 'title: Uri User\n\ncontent');
    mockExternalStorage.batchParseTidFiles.mockImplementationOnce(() => Promise.resolve(JSON.stringify([{ _filepath: `file://${userPath}`, title: 'Uri User' }])));

    const service = await createIndexedService(workspace);

    expect(service.getTrackedTiddlerFilePath('Uri User')).toBe(userPath);
  });

  it('fails the native index when its batch response is not an array', async () => {
    const workspace = createWorkspace();
    mockWorkspaces = [workspace];
    const userPath = `${workspace.wikiFolderLocation}/tiddlers/Malformed.tid`;
    mockFileSystem.writeFileSync(userPath, 'title: Malformed\n\ncontent');
    mockExternalStorage.batchParseTidFiles.mockResolvedValueOnce(JSON.stringify({ ok: true }));

    const service = new FileSystemWikiStorageService(workspace);
    await expect(service.indexReady).rejects.toThrow('native batch parser returned a non-array result');
    expect(service.getTrackedTiddlerFilePath('Malformed')).toBeUndefined();
  });

  it('saves plugin-typed tiddlers using runtime contentTypeInfo instead of fallback .tid', async () => {
    const workspace = createWorkspace();
    mockWorkspaces = [workspace];
    const service = await createIndexedService(workspace);

    // Simulate the WebView syncadaptor syncing plugin-registered types after boot.
    service.registerContentTypeInfo({
      'application/vnd.tldraw+json': { encoding: 'utf8', extension: '.tldr' },
    });

    await service.saveTiddler('My Whiteboard', {
      text: '{"shapes":[]}',
      title: 'My Whiteboard',
      type: 'application/vnd.tldraw+json',
    });

    const whiteboardPath = `${workspace.wikiFolderLocation}/tiddlers/My Whiteboard.tldr`;
    const metaPath = `${whiteboardPath}.meta`;
    expect(service.getTrackedTiddlerFilePath('My Whiteboard')).toBe(whiteboardPath);
    expect(mockFileSystem.existsSync(whiteboardPath)).toBe(true);
    expect(mockFileSystem.readFileSync(whiteboardPath)).toBe('{"shapes":[]}');
    expect(mockFileSystem.existsSync(metaPath)).toBe(true);
    expect(mockFileSystem.readFileSync(metaPath)).toContain('type: application/vnd.tldraw+json');
    expect(mockFileSystem.existsSync(`${workspace.wikiFolderLocation}/tiddlers/My Whiteboard.tid`)).toBe(false);
  });

  it('preserves existing non-.tid file extension when plugin type is unknown to native layer', async () => {
    const workspace = createWorkspace();
    mockWorkspaces = [workspace];
    const whiteboardPath = `${workspace.wikiFolderLocation}/tiddlers/My Whiteboard.tldr`;
    const metaPath = `${whiteboardPath}.meta`;
    mockFileSystem.writeFileSync(whiteboardPath, '{"shapes":[]}');
    mockFileSystem.writeFileSync(metaPath, 'title: My Whiteboard\ntype: application/vnd.tldraw+json');
    const service = await createIndexedService(workspace);

    // The plugin type is NOT registered — this simulates an older app build or a
    // plugin type that the WebView failed to sync. Saving must not convert to .tid.
    await service.saveTiddler('My Whiteboard', {
      text: '{"shapes":[{"id":"x"}]}',
      title: 'My Whiteboard',
      type: 'application/vnd.tldraw+json',
    });

    expect(service.getTrackedTiddlerFilePath('My Whiteboard')).toBe(whiteboardPath);
    expect(mockFileSystem.existsSync(whiteboardPath)).toBe(true);
    expect(mockFileSystem.readFileSync(whiteboardPath)).toBe('{"shapes":[{"id":"x"}]}');
    expect(mockFileSystem.existsSync(metaPath)).toBe(true);
    expect(mockFileSystem.readFileSync(metaPath)).toContain('type: application/vnd.tldraw+json');
    expect(mockFileSystem.existsSync(`${workspace.wikiFolderLocation}/tiddlers/My Whiteboard.tid`)).toBe(false);
  });

  it('still converts an existing plugin file to .tid when the user explicitly changes type to wikitext', async () => {
    const workspace = createWorkspace();
    mockWorkspaces = [workspace];
    const whiteboardPath = `${workspace.wikiFolderLocation}/tiddlers/My Whiteboard.tldr`;
    const metaPath = `${whiteboardPath}.meta`;
    mockFileSystem.writeFileSync(whiteboardPath, '{"shapes":[]}');
    mockFileSystem.writeFileSync(metaPath, 'title: My Whiteboard\ntype: application/vnd.tldraw+json');
    const service = await createIndexedService(workspace);

    // text/vnd.tiddlywiki is a known type; explicit type change should move
    // the file to .tid even if it was previously stored as .tldr.
    const tidPath = `${workspace.wikiFolderLocation}/tiddlers/My Whiteboard.tid`;
    await service.saveTiddler('My Whiteboard', {
      text: 'Converted to wikitext',
      title: 'My Whiteboard',
      type: 'text/vnd.tiddlywiki',
    });

    expect(service.getTrackedTiddlerFilePath('My Whiteboard')).toBe(tidPath);
    expect(mockFileSystem.existsSync(tidPath)).toBe(true);
    expect(mockFileSystem.readFileSync(tidPath)).toContain('Converted to wikitext');
    expect(mockFileSystem.existsSync(whiteboardPath)).toBe(false);
    expect(mockFileSystem.existsSync(metaPath)).toBe(false);
  });

  it('preserves unknown file extension and writes separate meta when registering a new runtime type afterwards', async () => {
    const workspace = createWorkspace();
    mockWorkspaces = [workspace];
    const customPath = `${workspace.wikiFolderLocation}/tiddlers/My Custom.custom`;
    const metaPath = `${customPath}.meta`;
    mockFileSystem.writeFileSync(customPath, 'body-before');
    mockFileSystem.writeFileSync(metaPath, 'title: My Custom\ntype: application/x-custom');
    const service = await createIndexedService(workspace);

    // First save without knowing the type: should preserve .custom via fallback.
    await service.saveTiddler('My Custom', {
      text: 'body-after',
      title: 'My Custom',
      type: 'application/x-custom',
    });
    expect(service.getTrackedTiddlerFilePath('My Custom')).toBe(customPath);
    expect(mockFileSystem.readFileSync(customPath)).toBe('body-after');
    expect(mockFileSystem.readFileSync(metaPath)).toContain('type: application/x-custom');

    // Now the WebView registers the type. Subsequent saves should use the registered info.
    service.registerContentTypeInfo({
      'application/x-custom': { encoding: 'utf8', extension: '.custom' },
    });
    await service.saveTiddler('My Custom', {
      text: 'body-after-registration',
      title: 'My Custom',
      type: 'application/x-custom',
    });
    expect(service.getTrackedTiddlerFilePath('My Custom')).toBe(customPath);
    expect(mockFileSystem.readFileSync(customPath)).toBe('body-after-registration');
  });

  it('preserves unknown plugin extension when routing generates a new path', async () => {
    const mainWorkspace = createWorkspace('/storage/emulated/0/TidGi/main');
    const subWikiWorkspace: IWikiWorkspace = {
      id: 'sub',
      name: 'Sub Wiki',
      syncedServers: [],
      type: 'wiki',
      wikiFolderLocation: '/storage/emulated/0/TidGi/sub',
      isSubWiki: true,
      mainWikiID: mainWorkspace.id,
    };
    mockWorkspaces = [mainWorkspace, subWikiWorkspace];

    // Whiteboard file exists in main workspace but is being routed to sub-wiki.
    const mainPath = `${mainWorkspace.wikiFolderLocation}/tiddlers/My Whiteboard.tldr`;
    const mainMetaPath = `${mainPath}.meta`;
    mockFileSystem.writeFileSync(mainPath, '{"shapes":[]}');
    mockFileSystem.writeFileSync(mainMetaPath, 'title: My Whiteboard\ntype: application/vnd.tldraw+json');

    const service = await createIndexedService(mainWorkspace);

    await service.saveTiddler('My Whiteboard', {
      text: '{"shapes":[{"id":"x"}]}',
      title: 'My Whiteboard',
      type: 'application/vnd.tldraw+json',
    }, subWikiWorkspace.id);

    // New path in sub-wiki must keep .tldr, not become .tid.
    const subPath = `${subWikiWorkspace.wikiFolderLocation}/My Whiteboard.tldr`;
    const subMetaPath = `${subPath}.meta`;
    expect(service.getTrackedTiddlerFilePath('My Whiteboard')).toBe(subPath);
    expect(mockFileSystem.readFileSync(subPath)).toBe('{"shapes":[{"id":"x"}]}');
    expect(mockFileSystem.readFileSync(subMetaPath)).toContain('type: application/vnd.tldraw+json');
    expect(mockFileSystem.existsSync(`${subWikiWorkspace.wikiFolderLocation}/My Whiteboard.tid`)).toBe(false);
  });
  it('indexes four legacy native files expanding to seven tiddlers and saves $:/language without losing siblings', async () => {
    const workspace = createWorkspace();
    mockWorkspaces = [workspace];
    const containerPath = `${workspace.wikiFolderLocation}/tiddlers/settings.json`;
    const siblings = [
      { title: 'Sibling A', text: 'alpha', tags: ['keep'], custom: { nested: true } },
      { title: 'Sibling B', text: 'beta' },
      { title: 'Sibling C', text: 'gamma' },
    ];
    const language = { title: '$:/language', text: '$:/languages/en-GB', custom: 'retain' };
    mockFileSystem.writeFileSync(containerPath, JSON.stringify([language, ...siblings]));
    for (const title of ['One', 'Two', 'Three']) {
      mockFileSystem.writeFileSync(`${workspace.wikiFolderLocation}/tiddlers/${title}.tid`, `title: ${title}\n\n${title}`);
    }
    const service = await createIndexedService(workspace);
    for (const title of ['$:/language', ...siblings.map(item => item.title)]) {
      expect(service.getTrackedTiddlerFilePath(title)).toBe(containerPath);
    }
    await expect(service.loadTiddlerText('Sibling A')).resolves.toBe('alpha');
    await service.saveTiddler('$:/language', { title: '$:/language', text: '$:/languages/zh-Hans' });
    expect(JSON.parse(mockFileSystem.readFileSync(containerPath))).toEqual([
      { ...language, text: '$:/languages/zh-Hans' },
      ...siblings,
    ]);
    expect(mockFileSystem.deletedPaths).toEqual([]);
  });

  it('serializes JSON member updates and removes only the selected member, preserving unknown records', async () => {
    const workspace = createWorkspace();
    mockWorkspaces = [workspace];
    const path = `${workspace.wikiFolderLocation}/tiddlers/combined.json`;
    const extra = { arbitrary: 'non-tiddler data' };
    // Native parsers skip non-tiddler entries; the underlying document must retain them.
    mockFileSystem.writeFileSync(path, JSON.stringify([{ title: 'A', text: 'old A' }, { title: 'B', text: 'old B' }, extra]));
    mockExternalStorage.batchParseTidFiles.mockResolvedValueOnce(JSON.stringify([
      { title: 'A', _filepath: path },
      { title: 'B', _filepath: path },
    ]));
    const service = await createIndexedService(workspace);
    await Promise.all([
      service.saveTiddler('A', { title: 'A', text: 'new A' }),
      service.saveTiddler('B', { title: 'B', text: 'new B' }),
    ]);
    expect(JSON.parse(mockFileSystem.readFileSync(path))).toEqual([
      { title: 'A', text: 'new A' },
      { title: 'B', text: 'new B' },
      extra,
    ]);
    await service.deleteTiddler('A');
    expect(JSON.parse(mockFileSystem.readFileSync(path))).toEqual([{ title: 'B', text: 'new B' }, extra]);
    expect(service.getTrackedTiddlerFilePath('A')).toBeUndefined();
    expect(service.getTrackedTiddlerFilePath('B')).toBe(path);
    await expect(service.loadTiddlerText('B')).resolves.toBe('new B');
    await service.deleteTiddler('B');
    expect(JSON.parse(mockFileSystem.readFileSync(path))).toEqual([extra]);
  });

  it('retains single-object JSON shape and fields while updating its text', async () => {
    const workspace = createWorkspace();
    mockWorkspaces = [workspace];
    const path = `${workspace.wikiFolderLocation}/tiddlers/single.json`;
    mockFileSystem.writeFileSync(path, JSON.stringify({ title: 'Single', text: 'before', custom: ['one', 'two'] }));
    const service = await createIndexedService(workspace);
    await service.saveTiddler('Single', { title: 'Single', text: 'after' });
    expect(JSON.parse(mockFileSystem.readFileSync(path))).toEqual({ title: 'Single', text: 'after', custom: ['one', 'two'] });
    await service.saveTiddler('Single', { title: 'Single', caption: 'Only metadata changed' });
    expect(JSON.parse(mockFileSystem.readFileSync(path))).toEqual({ title: 'Single', text: 'after', custom: ['one', 'two'], caption: 'Only metadata changed' });
    await service.deleteTiddler('Single');
    expect(mockFileSystem.existsSync(path)).toBe(false);
  });

  it('propagates malformed container errors and keeps its index on failed deletion', async () => {
    const workspace = createWorkspace();
    mockWorkspaces = [workspace];
    const path = `${workspace.wikiFolderLocation}/tiddlers/container.json`;
    mockFileSystem.writeFileSync(path, JSON.stringify([{ title: 'A', text: 'before' }]));
    const service = await createIndexedService(workspace);
    mockFileSystem.writeFileSync(path, '{broken');
    await expect(service.saveTiddler('A', { title: 'A', text: 'after' })).rejects.toThrow();
    await expect(service.deleteTiddler('A')).rejects.toThrow();
    await expect(service.loadTiddlerText('A')).rejects.toThrow();
    expect(service.getTrackedTiddlerFilePath('A')).toBe(path);
    expect(mockFileSystem.readFileSync(path)).toBe('{broken');
  });

  it('rejects foreign native provenance and rolls back partial indexing before retrying', async () => {
    const workspace = createWorkspace();
    mockWorkspaces = [workspace];
    const path = `${workspace.wikiFolderLocation}/tiddlers/A.tid`;
    mockFileSystem.writeFileSync(path, 'title: A\n\nbody');
    mockExternalStorage.batchParseTidFiles.mockResolvedValueOnce(JSON.stringify([
      { title: 'A', _filepath: path },
      { title: 'Other', _filepath: '/unrequested/Other.tid' },
    ]));
    const service = new FileSystemWikiStorageService(workspace);
    await expect(service.indexReady).rejects.toThrow('unexpected source path');
    expect(service.getTrackedTiddlerFilePath('A')).toBeUndefined();
    await service.indexReady;
    expect(service.getTrackedTiddlerFilePath('A')).toBe(path);
  });

  it('notifies every indexed member when a JSON container changes in git', async () => {
    const workspace = createWorkspace();
    mockWorkspaces = [workspace];
    const path = `${workspace.wikiFolderLocation}/tiddlers/container.json`;
    mockFileSystem.writeFileSync(path, JSON.stringify([{ title: 'A' }, { title: 'B' }]));
    const service = await createIndexedService(workspace);
    mockGitDiffChangedFiles.mockResolvedValueOnce([{ path: 'tiddlers/container.json', type: 'modify' }]);
    let subscription: ReturnType<ReturnType<typeof service.getWikiChangeObserver$>['subscribe']> | undefined;
    const changes = await new Promise(resolve => {
      subscription = service.getWikiChangeObserver$().subscribe(resolve);
    });
    subscription?.unsubscribe();
    expect(changes).toEqual({ A: { modified: true }, B: { modified: true } });
  });
  it('propagates JSON write failures without unregistering or deleting the source', async () => {
    const workspace = createWorkspace();
    mockWorkspaces = [workspace];
    const path = `${workspace.wikiFolderLocation}/tiddlers/container.json`;
    const original = JSON.stringify([{ title: 'A', text: 'before' }, { title: 'B' }]);
    mockFileSystem.writeFileSync(path, original);
    const service = await createIndexedService(workspace);
    mockExternalStorage.writeFileUtf8.mockRejectedValueOnce(new Error('disk full'));
    await expect(service.saveTiddler('A', { title: 'A', text: 'after' })).rejects.toThrow('disk full');
    mockExternalStorage.writeFileUtf8.mockRejectedValueOnce(new Error('disk full'));
    await expect(service.deleteTiddler('A')).rejects.toThrow('disk full');
    expect(mockFileSystem.readFileSync(path)).toBe(original);
    expect(service.getTrackedTiddlerFilePath('A')).toBe(path);
    expect(mockFileSystem.deletedPaths).toEqual([]);
  });

  it('moves one member to another workspace while keeping its container siblings', async () => {
    const workspace = createWorkspace();
    const subWiki = { ...createWorkspace('/storage/emulated/0/TidGi/sub'), id: 'sub', isSubWiki: true, mainWikiID: workspace.id };
    mockWorkspaces = [workspace, subWiki];
    const path = `${workspace.wikiFolderLocation}/tiddlers/container.json`;
    mockFileSystem.writeFileSync(path, JSON.stringify([{ title: 'A', text: 'old' }, { title: 'B', text: 'keep' }]));
    const service = await createIndexedService(workspace);
    await service.saveTiddler('A', { title: 'A', text: 'moved' }, subWiki.id);
    expect(JSON.parse(mockFileSystem.readFileSync(path))).toEqual([{ title: 'B', text: 'keep' }]);
    expect(service.getTrackedTiddlerFilePath('A')).toContain(subWiki.wikiFolderLocation);
    await expect(service.loadTiddlerText('A')).resolves.toBe('moved');
    await expect(service.loadTiddlerText('B')).resolves.toBe('keep');
  });

  it('indexes JSON containers without the Android native parser', async () => {
    const { Platform } = jest.requireMock<{ Platform: { OS: string } }>('react-native');
    const oldOS = Platform.OS;
    Platform.OS = 'ios';
    try {
      const workspace = createWorkspace();
      mockWorkspaces = [workspace];
      const path = `${workspace.wikiFolderLocation}/tiddlers/container.json`;
      mockFileSystem.writeFileSync(path, JSON.stringify([{ title: 'A', text: 'a' }, { title: 'B', text: 'b' }]));
      const service = await createIndexedService(workspace);
      expect(mockExternalStorage.batchParseTidFiles).not.toHaveBeenCalled();
      await service.saveTiddler('A', { title: 'A', text: 'changed' });
      await expect(service.loadTiddlerText('A')).resolves.toBe('changed');
      await expect(service.loadTiddlerText('B')).resolves.toBe('b');
    } finally {
      Platform.OS = oldOS;
    }
  });
  it('does not assume positional provenance even when a legacy batch returns an equal record count', async () => {
    const workspace = createWorkspace();
    mockWorkspaces = [workspace];
    const firstPath = `${workspace.wikiFolderLocation}/tiddlers/A.tid`;
    const secondPath = `${workspace.wikiFolderLocation}/tiddlers/B.tid`;
    mockFileSystem.writeFileSync(firstPath, 'title: A\n\nfirst');
    mockFileSystem.writeFileSync(secondPath, 'title: B\n\nsecond');
    mockExternalStorage.batchParseTidFiles.mockResolvedValueOnce(JSON.stringify([{ title: 'B' }, { title: 'A' }]));
    const service = await createIndexedService(workspace);
    expect(service.getTrackedTiddlerFilePath('A')).toBe(firstPath);
    expect(service.getTrackedTiddlerFilePath('B')).toBe(secondPath);
  });

  it('treats JSON with a meta companion as a body file, even if its data contains a title', async () => {
    const workspace = createWorkspace();
    mockWorkspaces = [workspace];
    const path = `${workspace.wikiFolderLocation}/tiddlers/data.json`;
    mockFileSystem.writeFileSync(path, JSON.stringify({ title: 'Data field', custom: 123 }));
    mockFileSystem.writeFileSync(`${path}.meta`, 'title: JSON Body\ntype: application/json');
    const service = await createIndexedService(workspace);
    await expect(service.loadTiddlerText('JSON Body')).resolves.toBe(JSON.stringify({ title: 'Data field', custom: 123 }));
    await service.saveTiddler('JSON Body', { title: 'JSON Body', type: 'application/json', text: '{"changed":true}' });
    expect(mockFileSystem.readFileSync(path)).toBe('{"changed":true}');
  });
  it('maintains related-chat Wiki lists while preserving tid headers and body', async () => {
    const workspace = createWorkspace();
    mockWorkspaces = [workspace];
    const path = `${workspace.wikiFolderLocation}/tiddlers/Note.tid`;
    const body = 'body\nmemeloop-relatedChats: this is body text';
    mockFileSystem.writeFileSync(path, `title: Note\ntags: [[Keep tag]]\ncustom: keep\nmemeloop-relatedChats: [[Old chat]] second\n\n${body}`);
    const service = await createIndexedService(workspace);
    await service.updateRelatedChats('Note', 'third', 'add');
    await service.updateRelatedChats('Note', 'New chat', 'first');
    expect(mockFileSystem.readFileSync(path)).toBe(`title: Note\ntags: [[Keep tag]]\ncustom: keep\nmemeloop-relatedChats: [[New chat]] [[Old chat]] second third\n\n${body}`);
    expect(service.getConversationBindings('New chat')).toEqual([{ title: 'Note', isDefault: true }]);
    expect(service.getConversationBindings('Old chat')).toEqual([{ title: 'Note', isDefault: false }]);
    for (const id of ['New chat', 'Old chat', 'second', 'third']) await service.updateRelatedChats('Note', id, 'remove');
    expect(mockFileSystem.readFileSync(path)).toBe(`title: Note\ntags: [[Keep tag]]\ncustom: keep\n\n${body}`);
    expect(service.getConversationBindings('New chat')).toEqual([]);
  });

  it('updates JSON related-chat fields without affecting container siblings or existing fields', async () => {
    const workspace = createWorkspace();
    mockWorkspaces = [workspace];
    const path = `${workspace.wikiFolderLocation}/tiddlers/notes.json`;
    const records = [{ title: 'Note', text: 'keep', custom: true }, { title: 'Sibling', text: 'other' }];
    mockFileSystem.writeFileSync(path, JSON.stringify(records));
    const service = await createIndexedService(workspace);
    await Promise.all([service.updateRelatedChats('Note', 'one', 'add'), service.updateRelatedChats('Note', 'two', 'add')]);
    expect(JSON.parse(mockFileSystem.readFileSync(path))).toEqual([{ ...records[0], 'memeloop-relatedChats': 'one two' }, records[1]]);
    await service.updateRelatedChats('Note', 'two', 'remove');
    await service.updateRelatedChats('Note', 'one', 'remove');
    expect(JSON.parse(mockFileSystem.readFileSync(path))).toEqual(records);
  });

  it('writes a binary note binding only to its meta companion and reports failed writes', async () => {
    const workspace = createWorkspace();
    mockWorkspaces = [workspace];
    const path = `${workspace.wikiFolderLocation}/tiddlers/image.png`;
    mockFileSystem.writeFileSync(path, 'aGVsbG8=', 'base64');
    mockFileSystem.writeFileSync(`${path}.meta`, 'title: Image\ntype: image/png\ncustom: keep');
    const service = await createIndexedService(workspace);
    mockExternalStorage.writeFileUtf8.mockRejectedValueOnce(new Error('disk full'));
    await expect(service.updateRelatedChats('Image', 'chat', 'add')).rejects.toThrow('disk full');
    expect(service.getConversationBindings('chat')).toEqual([]);
    await service.updateRelatedChats('Image', 'chat', 'add');
    expect(mockFileSystem.readFileSync(path)).toBe('aGVsbG8=');
    expect(mockFileSystem.readFileSync(`${path}.meta`)).toContain('memeloop-relatedChats: chat');
    expect(service.searchTiddlerTitles('ima')).toEqual(['Image']);
  });
});
