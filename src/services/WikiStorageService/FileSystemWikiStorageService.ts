/**
 * FileSystem-based Wiki Storage Service
 *
 * Architecture mirrors desktop's FileSystemAdaptor + boot.files pattern:
 *
 *   Desktop `boot.files[title]` → Mobile `#tiddlerFilePathByTitle`
 *
 * This registry is the SINGLE source of truth for file locations.
 * - Populated at init by `buildFileIndex()` (≈ desktop boot loading)
 * - Updated by `saveTiddler()` after each write
 * - Consulted by `deleteTiddler()` and `loadTiddlerText()` for direct lookup
 *
 * `deleteTiddler` follows desktop semantics exactly:
 *   - Registry has path → delete that file
 *   - Registry empty → tiddler was never on disk → succeed silently
 */

import { ExternalStorage, toPlainPath } from 'expo-tiddlywiki-filesystem-android-external-storage';
import { Platform } from 'react-native';
import { Observable } from 'rxjs';
import type { IChangedTiddlers, ITiddlerFields, ITiddlerFieldsParameter } from 'tiddlywiki';
import { getWikiTiddlerFolderPath } from '../../constants/paths';
import { useConfigStore } from '../../store/config';
import { IWikiWorkspace, useWorkspaceStore } from '../../store/workspace';
import { trackNewUserTiddlerCreated } from '../AnalyticsService';
import { changeRelatedChats, readRelatedChats, RELATED_CHATS_FIELD, type RelatedChatAction, stringifyRelatedChats } from '../ConversationEntryService/relatedChats';
import { gitDiffChangedFiles } from '../GitService';
import { type IScopedLogger, logFor } from '../LoggerService';
import { type ContentTypeInfoEntry } from './contentTypeInfo';
import {
  deleteFileWithEmptyParentsCleanup,
  ensureDirectory,
  fileExists,
  isExternalPath,
  listTiddlerIndexFilesRecursively,
  readBinaryFileAsBase64,
  readTextFile,
  writeBinaryFileFromBase64,
  writeTextFile,
} from './fileOperations';
import { ContentTypeRegistry, getBodyFilePathFromMetaPath, parseMetadataFile, processFields, replaceFileExtension } from './tiddlerFileParser';
import { TiddlerRoutingService } from './TiddlerRoutingService';
import { readTidgiConfig } from './tidgiConfigManager';
import { IWikiServerStatusObject } from './types';

/**
 * Service for reading/writing .tid/.meta files and JSON tiddler containers
 * Used by expo-file-system-syncadaptor in WebView
 */
export class FileSystemWikiStorageService {
  readonly #workspace: IWikiWorkspace;
  readonly #configStore = useConfigStore;
  readonly #contentTypeRegistry: ContentTypeRegistry;
  readonly #routingService: TiddlerRoutingService;
  readonly #logger: IScopedLogger;
  /**
   * Central file path registry — equivalent to desktop's `boot.files`.
   * Maps tiddler title → absolute file path on disk.
   * Populated once by `buildFileIndex()`, then kept in sync by save/delete.
   */
  readonly #tiddlerFilePathByTitle = new Map<string, string>();
  /**
   * Reverse lookup: absolute file path → tiddler titles (JSON containers can hold several).
   * Built alongside `#tiddlerFilePathByTitle` and kept in sync.
   * Used by `getWikiChangeObserver$` to map git-changed file paths back
   * to tiddler titles without re-parsing file headers.
   */
  readonly #titleByFilePath = new Map<string, Set<string>>();
  readonly #jsonContainerPaths = new Set<string>();
  #fileIndexBuilt = false;
  readonly #relatedChatsByTitle = new Map<string, string[]>();

  /**
   * Promise that resolves when `buildFileIndex()` has completed.
   * Any save/delete operations will await this before accessing the registry,
   * ensuring the index is fully populated.
   */
  indexReady: Promise<void> = Promise.resolve();

  #operationQueue: Promise<void> = Promise.resolve();

  constructor(workspace: IWikiWorkspace) {
    this.#workspace = workspace;
    this.#contentTypeRegistry = new ContentTypeRegistry();
    this.#routingService = new TiddlerRoutingService(this.#contentTypeRegistry);
    this.#logger = logFor(workspace.id);
  }

  async #runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const previousOperation = this.#operationQueue;
    let releaseCurrentOperation!: () => void;
    const currentOperation = new Promise<void>((resolve) => {
      releaseCurrentOperation = resolve;
    });
    this.#operationQueue = previousOperation.then(() => currentOperation, () => currentOperation);
    await previousOperation.catch(() => undefined);
    try {
      return await operation();
    } finally {
      releaseCurrentOperation();
    }
  }

  getWorkspace(): IWikiWorkspace {
    return this.#workspace;
  }

  /**
   * Register content type mappings discovered at runtime by the WebView.
   *
   * The static contentTypeInfo.ts is generated from TW's empty edition at build
   * time and does not include plugin types. The WebView syncadaptor calls this
   * after boot to sync `$tw.config.contentTypeInfo` so the native layer can
   * correctly save/load tiddlers created by plugins (e.g. whiteboard's
   * application/vnd.tldraw+json).
   */
  registerContentTypeInfo(info: Record<string, ContentTypeInfoEntry>): void {
    this.#contentTypeRegistry.register(info);
    this.#logger.log(`Registered ${Object.keys(info).length} runtime content type(s)`);
  }

  // ─── File Index (≈ desktop boot.files population) ──────────────────────

  #isBuildingFileIndex = false;

  /**
   * Scan ALL workspace folders (main + sub-wikis) and build the title→path
   * registry.  Equivalent to desktop's boot loading that populates
   * `boot.files` via `$tw.loadTiddlersFromPath`.
   *
   * Must be called once after construction, before any save/delete.
   */
  async buildFileIndex(): Promise<void> {
    await this.#runExclusive(async () => {
      if (this.#fileIndexBuilt) {
        this.#logger.log(`buildFileIndex: index already built (${this.#tiddlerFilePathByTitle.size} entries), skipping.`);
        return;
      }
      if (this.#isBuildingFileIndex) {
        return this.indexReady;
      }

      this.#isBuildingFileIndex = true;
      try {
        const startedAt = Date.now();
        const workspaces = this.#getRelatedWorkspaces();
        this.#logger.log(`buildFileIndex: scanning ${workspaces.length} workspace(s) for .tid/.meta files`);

        // Try native batch parsing first — a single bridge call that parses all
        // files in parallel using Java ForkJoinPool, ~100x faster than per-file
        // JS reads through the bridge.
        const nativeBatchParser = Platform.OS === 'android' && typeof ExternalStorage.batchParseTidFiles === 'function'
          ? ExternalStorage.batchParseTidFiles.bind(ExternalStorage)
          : undefined;

        for (const workspace of workspaces) {
          const folderPath = getWikiTiddlerFolderPath(workspace);
          const plainFolderPath = toPlainPath(folderPath);
          this.#logger.log(`buildFileIndex: scanning ${plainFolderPath}`);

          if (nativeBatchParser !== undefined) {
            await this.#indexDirectoryNative(plainFolderPath, nativeBatchParser);
          } else {
            await this.#indexDirectory(folderPath);
          }
        }

        const elapsed = Date.now() - startedAt;
        this.#logger.log(`buildFileIndex: completed in ${elapsed}ms. Indexed ${this.#tiddlerFilePathByTitle.size} tiddler(s)`);
        console.log(`${new Date().toISOString()} [WikiStorageService] buildFileIndex completed in ${elapsed}ms, ${this.#tiddlerFilePathByTitle.size} tiddlers`);
        this.#fileIndexBuilt = true;
      } catch (error) {
        this.#tiddlerFilePathByTitle.clear();
        this.#titleByFilePath.clear();
        this.#jsonContainerPaths.clear();
        this.#relatedChatsByTitle.clear();
        throw error;
      } finally {
        this.#isBuildingFileIndex = false;
      }
    });
  }

  /**
   * Native-accelerated index building: list files, batch-parse in Kotlin,
   * extract title→path pairs from the result. One bridge call for file
   * listing + one for batch parsing vs thousands of per-file reads.
   */
  async #indexDirectoryNative(
    plainFolderPath: string,
    batchParser: (filePaths: string[], quickLoadMode: boolean) => Promise<string>,
  ): Promise<void> {
    try {
      const info = await ExternalStorage.getInfo(plainFolderPath);
      if (!info.exists || !info.isDirectory) return;

      const relativePaths = await ExternalStorage.readDirRecursive(plainFolderPath);
      const relativePathSet = new Set(relativePaths);
      const tidFiles = relativePaths.filter((p: string) => p.endsWith('.tid') || p.endsWith('.meta') || (p.endsWith('.json') && !relativePathSet.has(`${p}.meta`)));
      const absolutePaths = tidFiles.map((p: string) => `${plainFolderPath}${plainFolderPath.endsWith('/') ? '' : '/'}${p}`);

      if (absolutePaths.length === 0) return;

      // Parse in quickLoadMode to skip text content — we only need titles.
      // Process in batches of 500 to avoid a single enormous bridge call.
      const BATCH_SIZE = 500;
      // For internal storage paths, convert plain paths back to file:// URIs
      // so the index is consistent with the rest of the codebase (which uses
      // file:// URIs for expo-file-system File/Directory operations).
      const isExternal = isExternalPath(plainFolderPath);
      for (let index = 0; index < absolutePaths.length; index += BATCH_SIZE) {
        const batch = absolutePaths.slice(index, index + BATCH_SIZE);
        const jsonString = await batchParser(batch, true);
        const parsed = JSON.parse(jsonString) as unknown;
        if (!Array.isArray(parsed)) throw new Error('native batch parser returned a non-array result');
        let tiddlers = parsed as unknown[];
        // Old native modules omit provenance for expanded JSON arrays. Even
        // equal result/input counts cannot establish positional correspondence.
        if (tiddlers.some(tiddler => isNativeTiddlerRecord(tiddler) && typeof tiddler._filepath !== 'string')) {
          tiddlers = [];
          for (const sourcePath of batch) {
            const records: unknown = JSON.parse(await batchParser([sourcePath], true));
            if (!Array.isArray(records)) throw new Error('native batch parser returned a non-array result');
            for (const record of records) {
              if (!isNativeTiddlerRecord(record)) throw new Error('native batch parser returned an invalid tiddler');
              if (typeof record._filepath === 'string' && toPlainPath(record._filepath) !== sourcePath) {
                throw new Error('native batch parser returned an unexpected source path');
              }
              tiddlers.push({ ...record, _filepath: sourcePath });
            }
          }
        }
        for (let resultIndex = 0; resultIndex < tiddlers.length; resultIndex++) {
          const tiddler = tiddlers[resultIndex];
          if (!isNativeTiddlerRecord(tiddler)) {
            throw new Error(`native batch parser returned an invalid tiddler at index ${resultIndex}`);
          }
          const title = tiddler.title;
          if (typeof title !== 'string' || title.length === 0) {
            throw new Error(`native batch parser returned a tiddler without a title at index ${resultIndex}`);
          }

          const taggedPath = tiddler._filepath;
          if (typeof taggedPath !== 'string' || taggedPath.length === 0) {
            throw new Error(`native batch parser omitted source path at index ${resultIndex}`);
          }
          const plainPath = toPlainPath(taggedPath);
          if (!batch.includes(plainPath)) {
            throw new Error(`native batch parser returned an unexpected source path at index ${resultIndex}`);
          }
          const isMetaFile = plainPath.endsWith('.meta');
          // For .meta companions, register the body file path, not the .meta file.
          const bodyPlainPath = isMetaFile ? getBodyFilePathFromMetaPath(plainPath) : plainPath;
          // Store file:// URI for internal paths so ensureDirectory / File() work
          const storedPath = isExternal ? bodyPlainPath : `file://${bodyPlainPath}`;
          this.#tiddlerFilePathByTitle.set(title, storedPath);
          this.#cacheRelatedChats(title, tiddler[RELATED_CHATS_FIELD]);
          this.#registerFileTitle(bodyPlainPath, title);
          // Also map the .meta path so metadata-only changes are detected.
          if (isMetaFile) {
            this.#registerFileTitle(plainPath, title);
          }
        }
      }
      for (const sourcePath of absolutePaths) {
        if (sourcePath.endsWith('.json') && !absolutePaths.includes(`${sourcePath}.meta`)) {
          await this.#indexJsonContainer(this.#toStoredFilePath(sourcePath), false);
        }
      }
    } catch (error) {
      console.warn(`buildFileIndex (native): failed to scan ${plainFolderPath}: ${(error as Error).message}`);
      throw error;
    }
  }

  /**
   * Recursively scan .tid/.json/.meta files and register their titles.
   * For .meta companions, the body file path is registered instead.
   */
  async #indexDirectory(directoryPath: string): Promise<void> {
    try {
      const tidFilePaths = await listTiddlerIndexFilesRecursively(directoryPath);
      for (const filePath of tidFilePaths) {
        if (filePath.endsWith('.json')) {
          if (!tidFilePaths.includes(`${filePath}.meta`)) await this.#indexJsonContainer(filePath);
        } else {
          await this.#indexTiddlerFile(filePath);
        }
      }
    } catch (error) {
      console.warn(`buildFileIndex: failed to scan ${directoryPath}: ${(error as Error).message}`);
      throw error;
    }
  }

  /**
   * Read the `title:` field from a .tid file or .meta companion and register it.
   * For .meta files, register the companion body path (e.g. `.md`) so later
   * reads/writes operate on the body file.
   */
  async #indexTiddlerFile(filePath: string): Promise<void> {
    try {
      const content = await readTextFile(filePath);
      const isMetaFile = filePath.endsWith('.meta');
      const title = isMetaFile
        ? this.#extractTitleFromMeta(content)
        : this.#extractTitleFromHeader(content);
      if (title) {
        const storedPath = isMetaFile
          ? this.#toStoredFilePath(getBodyFilePathFromMetaPath(filePath))
          : filePath;
        this.#tiddlerFilePathByTitle.set(title, storedPath);
        const header = isMetaFile ? content : content.split(/\r?\n\r?\n/, 1)[0];
        this.#cacheRelatedChats(title, parseMetadataFile(header)[RELATED_CHATS_FIELD]);
        this.#registerFileTitle(toPlainPath(storedPath), title);
        // Also map the .meta path so metadata-only changes are detected.
        if (isMetaFile) {
          this.#registerFileTitle(toPlainPath(filePath), title);
        }
      }
    } catch (error) {
      this.#logger.warn(`buildFileIndex: skipped unreadable tiddler file ${filePath}`, error);
    }
  }

  /**
   * Convert a plain file path to the stored format:
   * - file:// URIs for internal storage
   * - plain paths for external storage
   */
  #toStoredFilePath(filePath: string): string {
    return isExternalPath(filePath) ? filePath : `file://${toPlainPath(filePath)}`;
  }

  /**
   * Extract the `title:` field value from a .meta file.
   */
  #extractTitleFromMeta(content: string): string | undefined {
    const fields = parseMetadataFile(content);
    return typeof fields.title === 'string' ? fields.title.trim() : undefined;
  }

  /**
   * Extract the `title:` field value from a .tid file header.
   * Only reads up to the first blank line (header section).
   */
  #extractTitleFromHeader(content: string): string | undefined {
    const blankLineIndex = content.indexOf('\n\n');
    const header = blankLineIndex >= 0 ? content.substring(0, blankLineIndex) : content;
    const match = /^title:\s*(.+)$/m.exec(header);
    return match?.[1]?.trim();
  }

  getStatus(): Promise<IWikiServerStatusObject> {
    return Promise.resolve({
      anonymous: false,
      read_only: false,
      space: {
        recipe: 'default',
      },
      username: this.#configStore.getState().userName,
    });
  }

  getTrackedTiddlerFilePath(title: string): string | undefined {
    return this.#tiddlerFilePathByTitle.get(title);
  }

  async getRelatedWorkspacesRoutingConfig(): Promise<
    Array<{
      fileSystemPathFilter: string | null;
      fileSystemPathFilterEnable: boolean;
      id: string;
      includeTagTree: boolean;
      isSubWiki: boolean;
      mainWikiID: string | null;
      name: string;
      order: number;
      tagNames: string[];
    }>
  > {
    const relatedWorkspaces = this.#getRelatedWorkspaces();
    const result = await Promise.all(relatedWorkspaces.map(async (workspace) => {
      const config = await readTidgiConfig(workspace);
      return {
        id: workspace.id,
        name: config.name ?? workspace.name,
        order: workspace.order ?? 0,
        isSubWiki: workspace.isSubWiki === true,
        mainWikiID: workspace.mainWikiID ?? null,
        tagNames: Array.isArray(config.tagNames) ? config.tagNames : [],
        includeTagTree: config.includeTagTree === true,
        fileSystemPathFilterEnable: config.fileSystemPathFilterEnable === true,
        fileSystemPathFilter: typeof config.fileSystemPathFilter === 'string' ? config.fileSystemPathFilter : null,
      };
    }));
    return result.sort((workspaceA, workspaceB) => workspaceA.order - workspaceB.order);
  }

  /**
   * Save tiddler to filesystem.
   * - .tid types → single self-contained file (header + body)
   * - Non-.tid types (e.g. .md, .txt, .svg) → body file + .meta companion
   * Returns e-tag for the saved tiddler.
   *
   * Mirrors desktop's saveTiddler flow:
   *   1. getTiddlerFileInfo → determine target path
   *      - if existing file is already in the correct target directory → reuse path (overwrite)
   *      - if directory changed → generate new path
   *   2. saveTiddlerToFile → write to target path
   *   3. cleanupTiddlerFiles → if old path ≠ new path, delete old file (MOVE semantic)
   *   4. boot.files[title] = savedFileInfo → update registry
   */
  async saveTiddler(title: string, fields: ITiddlerFieldsParameter, targetWorkspaceId?: string): Promise<string> {
    await this.indexReady;
    return this.#runExclusive(async () => {
      try {
        const { text, title: _, ...fieldsToSave } = fields as (ITiddlerFieldsParameter & { text?: string; title: string });

        // Remove null/undefined fields (create new object to avoid readonly issues)
        const mutableFields: Record<string, unknown> = {};
        Object.keys(fieldsToSave).forEach(key => {
          const value = fieldsToSave[key];
          if (value !== null && value !== undefined) {
            mutableFields[key] = value;
          }
        });

        const processedFields = processFields({ title, ...mutableFields });
        const changeCount = '0';
        const Etag = `"default/${encodeURIComponent(title)}/${changeCount}:"`;

        const targetWorkspace = this.#resolveTargetWorkspace(targetWorkspaceId);
        const targetDirectory = targetWorkspace.wikiFolderLocation;
        this.#logger.log(`saveTiddler "${title}" target workspace=${targetWorkspace.id}`);

        // ─── Desktop getTiddlerFileInfo equivalent ───────────────────────
        // Check if the existing file is already in the correct target directory
        // AND uses the correct extension for this tiddler type. If yes → overwrite
        // in place. If the type changed (e.g. default → markdown), generate a new
        // path and delete the old file to match desktop's move semantic.
        const oldPath = this.#tiddlerFilePathByTitle.get(title);
        const isJsonContainer = oldPath !== undefined && this.#jsonContainerPaths.has(toPlainPath(oldPath));
        if (isJsonContainer && this.#isPathWithinDirectory(oldPath, targetDirectory)) {
          await this.#updateJsonContainer(oldPath, title, { ...mutableFields, title, ...(text === undefined ? {} : { text }) });
          if (RELATED_CHATS_FIELD in mutableFields) this.#cacheRelatedChats(title, mutableFields[RELATED_CHATS_FIELD]);
          return Etag;
        }

        // Resolve the target extension. Plugin types unknown to the build-time
        // static table will be resolved via the runtime registry after the
        // WebView syncs $tw.config.contentTypeInfo. If still unknown, conservatively
        // reuse the existing file's extension to avoid converting a plugin file
        // (e.g. .tldr whiteboard) into a .tid and corrupting its format.
        const expectedExtension = this.#resolveTargetExtension(processedFields, oldPath);
        const isSeparateMetaType = expectedExtension !== '.tid';
        // Safety: if index is corrupted (e.g. native batch parser ordering bug),
        // the oldPath might belong to a different title. Verify via reverse index.
        const oldPathOwner = oldPath ? this.#getIndexedTitleForPath(oldPath) : undefined;
        const oldPathIsValid = isJsonContainer || oldPath === undefined || oldPathOwner === undefined || oldPathOwner === title;
        if (!oldPathIsValid) {
          this.#logger.warn(
            `saveTiddler "${title}": index corruption detected — oldPath belongs to "${oldPathOwner}": ${toPlainPath(oldPath)}. ` +
              `Falling back to generating a new path.`,
          );
        }
        const shouldTrackCreatedUserTiddler = oldPath === undefined && !title.startsWith('$:/');
        let fullPath: string;

        if (oldPathIsValid && oldPath && this.#isPathWithinDirectory(oldPath, targetDirectory) && oldPath.toLowerCase().endsWith(expectedExtension.toLowerCase())) {
          // File is already in the correct workspace directory with the right extension — overwrite in place
          fullPath = oldPath;
        } else {
          // Directory changed, type changed, or no existing file — generate new path
          const tiddlerFolderPath = getWikiTiddlerFolderPath(targetWorkspace);
          await ensureDirectory(tiddlerFolderPath);

          const relativePath = await this.#routingService.getTiddlerFilePath(title, processedFields as ITiddlerFields, targetWorkspace);
          // RoutingService derives its extension from the tiddler type. For unknown
          // plugin types it may return .tid while our conservative fallback resolved
          // expectedExtension to the existing file's extension (e.g. .tldr). Ensure
          // the generated path matches expectedExtension so we don't write separate-
          // meta content into a .tid file and corrupt the body format.
          fullPath = `${targetWorkspace.wikiFolderLocation}/${replaceFileExtension(relativePath, expectedExtension)}`;
        }

        // Ensure parent directory exists
        const parentDirectory = fullPath.substring(0, fullPath.lastIndexOf('/'));
        await ensureDirectory(parentDirectory);

        // Write the tiddler file
        const allFields = { ...fieldsToSave } as Record<string, unknown>;
        if (processedFields._canonical_uri) {
          allFields._canonical_uri = processedFields._canonical_uri;
        }
        if (isSeparateMetaType) {
          await this.#saveSeparateMetaTiddler(title, text ?? '', allFields, fullPath);
        } else {
          await this.#saveTextTiddler(title, text ?? '', allFields, fullPath);
        }
        const plainSavePath = toPlainPath(fullPath);
        this.#logger.log(`saveTiddler "${title}" → ${plainSavePath}`);
        console.log(`${new Date().toISOString()} [WikiStorageService] saveTiddler "${title}" written to ${plainSavePath}`);

        // ─── Desktop cleanupTiddlerFiles equivalent ──────────────────────
        // If the file moved to a different location (routing changed),
        // delete the old file. This implements the MOVE semantic.
        if (oldPath && oldPath !== fullPath) {
          // Safety check: verify oldPath actually belongs to this title.
          // A corrupted index (e.g. from native batch parsing order issues)
          // could map a different tiddler's path to this title, and blindly
          // deleting it would destroy data.
          const oldPathOwner = this.#getIndexedTitleForPath(oldPath);
          if (isJsonContainer) {
            await this.#updateJsonContainer(oldPath, title);
            this.#unregisterFileTitle(oldPath, title);
          } else if (oldPathOwner !== undefined && oldPathOwner !== title) {
            this.#logger.warn(
              `saveTiddler "${title}": refusing to cleanup oldPath owned by "${oldPathOwner}": ${toPlainPath(oldPath)}. ` +
                `This indicates a corrupted file index — consider rebuilding.`,
            );
          } else {
            // Remove old reverse index entry
            this.#titleByFilePath.delete(toPlainPath(oldPath));
            try {
              if (await fileExists(oldPath)) {
                await deleteFileWithEmptyParentsCleanup(oldPath, this.#getCleanupStopDirectory(oldPath));
              }
              // Best-effort .meta companion cleanup
              const oldMetaPath = `${oldPath}.meta`;
              if (await fileExists(oldMetaPath)) {
                await deleteFileWithEmptyParentsCleanup(oldMetaPath, this.#getCleanupStopDirectory(oldMetaPath));
              }
            } catch (error) {
              console.warn(`saveTiddler cleanup: failed to remove old file ${oldPath}: ${(error as Error).message}`);
            }
          }
        }

        // Update registries (≈ desktop boot.files[title] = savedFileInfo)
        this.#tiddlerFilePathByTitle.set(title, fullPath);
        this.#cacheRelatedChats(title, allFields[RELATED_CHATS_FIELD]);
        this.#registerFileTitle(toPlainPath(fullPath), title);
        // For non-tid companions (.md, .txt, .svg, etc.), also map the .meta path
        // so metadata-only changes are detected by the change observer.
        if (isSeparateMetaType) {
          this.#registerFileTitle(`${toPlainPath(fullPath)}.meta`, title);
        }

        if (shouldTrackCreatedUserTiddler) {
          void trackNewUserTiddlerCreated(targetWorkspace.isSubWiki === true);
        }

        return Etag;
      } catch (error) {
        this.#logger.error(`Failed to save tiddler "${title}":`, error);
        throw error;
      }
    });
  }

  /**
   * Check if a file path is within a directory tree.
   * Handles both plain paths and file:// URIs by normalizing before comparison.
   * Mirrors desktop's: normalizedExisting.startsWith(normalizedTarget)
   */
  #isPathWithinDirectory(filePath: string, directoryPath: string): boolean {
    const normalizedFile = toPlainPath(filePath);
    const normalizedDirectory = toPlainPath(directoryPath);
    // Ensure directory ends with / for proper prefix matching
    const directoryWithSlash = normalizedDirectory.endsWith('/') ? normalizedDirectory : `${normalizedDirectory}/`;
    return normalizedFile.startsWith(directoryWithSlash);
  }

  #isSameFilePath(firstPath: string, secondPath: string): boolean {
    return toPlainPath(firstPath).replace(/\/$/, '') === toPlainPath(secondPath).replace(/\/$/, '');
  }

  /**
   * Resolve the target file extension for a tiddler write.
   *
   * Priority:
   *   1. _canonical_uri tiddlers always use .tid
   *   2. If the tiddler type is known (static or runtime registry) and maps to a
   *      non-.tid extension, use that extension
   *   3. If the type is unknown but an existing non-.tid file is already indexed
   *      for this title, reuse its extension to avoid corrupting plugin files
   *      (e.g. whiteboard's .tldr)
   *   4. Fallback to .tid
   *
   * This prevents plugin-created files from being silently converted to .tid
   * when the mobile build-time static contentTypeInfo lacks the plugin type.
   */
  #resolveTargetExtension(fields: { type?: string; _canonical_uri?: string }, oldPath: string | undefined): string {
    // _canonical_uri forces .tid format (official TW behavior)
    if (typeof fields._canonical_uri === 'string' && fields._canonical_uri.length > 0) {
      return '.tid';
    }

    const typeExtension = this.#contentTypeRegistry.getBodyFileExtension(fields);
    if (typeExtension !== '.tid') {
      return typeExtension;
    }

    // Type resolved to .tid. If the type is actually unknown to us (plugin type
    // not in static/runtime registry) but an existing non-.tid file is indexed,
    // preserve that extension to avoid corrupting plugin files (e.g. whiteboard's
    // .tldr). If the type is explicitly wikitext, we intentionally move to .tid.
    if (!this.#contentTypeRegistry.isKnown(fields.type)) {
      if (typeof oldPath === 'string') {
        const plainOldPath = toPlainPath(oldPath);
        const lastDotIndex = plainOldPath.lastIndexOf('.');
        if (lastDotIndex > 0) {
          const oldExtension = plainOldPath.slice(lastDotIndex);
          if (oldExtension !== '.tid') {
            return oldExtension;
          }
        }
      }
    }

    return '.tid';
  }

  #getIndexedTitleForPath(filePath: string): string | undefined {
    return this.#titleByFilePath.get(toPlainPath(filePath))?.values().next().value;
  }

  #resolveDeleteFilePath(title: string, exactFilePath: string | undefined, registryPath: string | undefined): string | undefined {
    if (typeof exactFilePath !== 'string' || exactFilePath.length === 0) {
      return registryPath;
    }

    if (typeof registryPath === 'string' && registryPath.length > 0) {
      if (this.#isSameFilePath(exactFilePath, registryPath)) {
        return registryPath;
      }
      const exactPathOwner = this.#getIndexedTitleForPath(exactFilePath);
      if (exactPathOwner === title) {
        return exactFilePath;
      }
      this.#logger.warn(`deleteTiddler "${title}": ignoring caller filepath owned by ${exactPathOwner ?? 'unknown title'}: ${toPlainPath(exactFilePath)}`);
      return registryPath;
    }

    const exactPathOwner = this.#getIndexedTitleForPath(exactFilePath);
    if (exactPathOwner !== undefined && exactPathOwner !== title) {
      this.#logger.warn(`deleteTiddler "${title}": refusing to delete filepath owned by ${exactPathOwner}: ${toPlainPath(exactFilePath)}`);
      return undefined;
    }
    return exactFilePath;
  }

  /**
   * Resolve which workspace to save the tiddler into.
   *
   * Routing logic lives in the syncadaptor (WebView side) which has full
   * $tw.wiki access for tag-tree / filter matching.  The syncadaptor passes
   * the resolved `targetWorkspaceId` to us — we just look it up.
   *
   * This mirrors desktop's pattern where getTiddlerFileInfo (which has
   * access to the wiki) determines the target directory, and the storage
   * layer just writes to it.
   */
  #resolveTargetWorkspace(targetWorkspaceId?: string): IWikiWorkspace {
    if (this.#workspace.isSubWiki === true) {
      return this.#workspace;
    }

    if (typeof targetWorkspaceId === 'string' && targetWorkspaceId !== '') {
      const relatedWorkspaces = this.#getRelatedWorkspaces();
      const found = relatedWorkspaces.find(workspace => workspace.id === targetWorkspaceId);
      if (found) return found;
    }

    return this.#workspace;
  }

  #getRelatedWorkspaces(): IWikiWorkspace[] {
    const allWikiWorkspaces = useWorkspaceStore.getState().workspaces
      .filter((workspace): workspace is IWikiWorkspace => workspace.type === 'wiki');

    const mainWorkspaceID = this.#workspace.isSubWiki === true && typeof this.#workspace.mainWikiID === 'string'
      ? this.#workspace.mainWikiID
      : this.#workspace.id;

    return allWikiWorkspaces.filter(workspace => workspace.id === mainWorkspaceID || (workspace.isSubWiki === true && workspace.mainWikiID === mainWorkspaceID));
  }

  #getCleanupStopDirectory(filePath: string): string | undefined {
    const plainPath = toPlainPath(filePath);
    const relatedWorkspaces = this.#getRelatedWorkspaces();
    for (const workspace of relatedWorkspaces) {
      const stopDirectory = getWikiTiddlerFolderPath(workspace);
      const plainStopDirectory = toPlainPath(stopDirectory).replace(/\/$/, '');
      if (plainPath.startsWith(`${plainStopDirectory}/`) || plainPath === plainStopDirectory) {
        return stopDirectory;
      }
    }
    return undefined;
  }

  /**
   * Build TiddlyWiki header lines from a tiddler's fields.
   * Excludes the `text`, `title`, and `bag` fields; title is added separately.
   */
  #buildTiddlerHeaderLines(title: string, fields: Record<string, unknown>): string[] {
    const headerLines: string[] = [];
    for (const key of Object.keys(fields)) {
      if (key !== 'text' && key !== 'title' && key !== 'bag') {
        const value = fields[key];
        // Convert arrays to TW format
        if (Array.isArray(value)) {
          const formatted = (value as string[]).map(v => v.includes(' ') ? `[[${v}]]` : v).join(' ');
          headerLines.push(`${key}: ${formatted}`);
        } else if (typeof value === 'string') {
          headerLines.push(`${key}: ${value}`);
        } else if (typeof value === 'number' || typeof value === 'boolean') {
          headerLines.push(`${key}: ${String(value)}`);
        } else if (value !== undefined && value !== null) {
          headerLines.push(`${key}: ${JSON.stringify(value)}`);
        }
      }
    }

    // Add title field
    headerLines.unshift(`title: ${title}`);
    return headerLines;
  }

  /**
   * Save text tiddler as .tid file
   */
  async #saveTextTiddler(title: string, text: string, fields: Record<string, unknown>, filePath: string): Promise<void> {
    const headerLines = this.#buildTiddlerHeaderLines(title, fields);
    // Combine header and text with blank line separator
    // Note: Consider atomic write (write-to-temp-then-rename) for crash safety
    const content = text ? headerLines.join('\n') + '\n\n' + text : headerLines.join('\n');
    await writeTextFile(filePath, content);
  }

  /**
   * Save tiddler whose body and metadata are separate files (.md+.meta, .txt+.meta, etc.).
   * Matches TiddlyWiki Desktop's behavior: uses the encoding from contentTypeInfo
   * so base64 types (images, PDFs, etc.) are written as decoded binary bytes.
   */
  async #saveSeparateMetaTiddler(title: string, text: string, fields: Record<string, unknown>, filePath: string): Promise<void> {
    const headerLines = this.#buildTiddlerHeaderLines(title, fields);
    const tiddlerType = (fields.type ?? 'text/plain') as string;
    const encoding = this.#contentTypeRegistry.getEncoding(tiddlerType);
    // Body file: write with correct encoding (utf8 text or decoded base64 binary)
    if (encoding === 'base64') {
      await writeBinaryFileFromBase64(filePath, text);
    } else {
      await writeTextFile(filePath, text);
    }
    // Companion .meta file: always UTF-8 headers
    await writeTextFile(`${filePath}.meta`, headerLines.join('\n'));
  }

  // ─── Delete (≈ desktop FileSystemAdaptor.deleteTiddler) ─────────────

  /**
   * Delete a tiddler's file from disk.
   *
   * Mirrors desktop logic exactly:
   *   const fileInfo = boot.files[title];
   *   if (!fileInfo) { callback(null, null); return; }
   *   deleteTiddlerFile(fileInfo);
   *
   * The file path registry (`#tiddlerFilePathByTitle`) is our `boot.files`.
   * If the registry has no entry, the tiddler was never persisted — succeed
   * silently, exactly like desktop.
   */
  async deleteTiddler(title: string, exactFilePath?: string): Promise<boolean> {
    await this.indexReady;
    return this.#runExclusive(async () => {
      // Resolve the file path: prefer caller-supplied path, then registry
      const registryPath = this.#tiddlerFilePathByTitle.get(title);
      const filePath = this.#resolveDeleteFilePath(title, exactFilePath, registryPath);

      if (!filePath) {
        // Not in registry — tiddler was never on disk (e.g. in-memory draft).
        // Desktop: callback(null, null);  Mobile: return true.
        this.#logger.log(`deleteTiddler "${title}": not in registry, nothing to delete`);
        return true;
      }

      if (this.#jsonContainerPaths.has(toPlainPath(filePath))) {
        await this.#updateJsonContainer(filePath, title);
        this.#tiddlerFilePathByTitle.delete(title);
        this.#relatedChatsByTitle.delete(title);
        this.#unregisterFileTitle(filePath, title);
        return true;
      }

      this.#logger.log(`deleteTiddler "${title}" → ${toPlainPath(filePath)}`);
      this.#logger.log('deleteTiddler input details', {
        exactFilePath,
        registryPath,
        resolvedPath: filePath,
        title,
      });

      try {
        const exists = await fileExists(filePath);
        this.#logger.log(`deleteTiddler exists(${toPlainPath(filePath)}) => ${String(exists)}`);
        if (exists) {
          await deleteFileWithEmptyParentsCleanup(filePath, this.#getCleanupStopDirectory(filePath));
          // Verify deletion succeeded
          const stillExists = await fileExists(filePath);
          this.#logger.log(`deleteTiddler verify exists(${toPlainPath(filePath)}) => ${String(stillExists)}`);
          if (stillExists) {
            this.#logger.error(`deleteTiddler "${title}": file still exists after delete! path=${toPlainPath(filePath)}`);
          }
        } else {
          // The file was not found at the registered path. This can happen when
          // the path format (URI vs plain) drifted between save and delete.
          // Try with the normalized plain path as a fallback.
          const plainPath = toPlainPath(filePath);
          const existsPlain = await fileExists(plainPath);
          this.#logger.log(`deleteTiddler fallback exists(${plainPath}) => ${String(existsPlain)}`);
          if (existsPlain) {
            this.#logger.warn(`deleteTiddler "${title}": file not found at registered path, but found via plain path. Deleting ${plainPath}`);
            await deleteFileWithEmptyParentsCleanup(plainPath, this.#getCleanupStopDirectory(filePath));
          } else {
            this.#logger.warn(`deleteTiddler "${title}": file not found at ${toPlainPath(filePath)} (may have been externally removed)`);
          }
        }
        // Best-effort .meta companion cleanup
        const metaPath = `${filePath}.meta`;
        if (await fileExists(metaPath)) {
          await deleteFileWithEmptyParentsCleanup(metaPath, this.#getCleanupStopDirectory(metaPath));
        }
      } catch (error) {
        this.#logger.error(`deleteTiddler "${title}": failed to remove ${toPlainPath(filePath)}:`, error);
      }

      this.#tiddlerFilePathByTitle.delete(title);
      this.#relatedChatsByTitle.delete(title);
      this.#titleByFilePath.delete(toPlainPath(filePath));
      this.#titleByFilePath.delete(`${toPlainPath(filePath)}.meta`);
      if (typeof registryPath === 'string' && registryPath !== filePath) {
        this.#titleByFilePath.delete(toPlainPath(registryPath));
        this.#titleByFilePath.delete(`${toPlainPath(registryPath)}.meta`);
      }
      return true;
    });
  }

  // ─── Load ──────────────────────────────────────────────────────────────

  /**
   * Load the text body of a tiddler from its on-disk file.
   * Uses the registry for direct path lookup — no searching needed.
   * - .tid files: body is everything after the first blank line.
   * - Non-.tid files: body-only file, encoding determined by contentTypeInfo.
   *   base64 types (images, PDFs, etc.) return the base64 string matching TW.
   */
  async loadTiddlerText(title: string): Promise<string | undefined> {
    const filePath = this.#tiddlerFilePathByTitle.get(title);
    if (!filePath) {
      return undefined;
    }
    if (this.#jsonContainerPaths.has(toPlainPath(filePath))) {
      const document = await this.#readJsonContainer(filePath);
      const record = (Array.isArray(document) ? document : [document]).find(item => isJsonTiddler(item) && item.title === title);
      if (!isJsonTiddler(record)) throw new Error(`JSON container no longer contains "${title}"`);
      return typeof record.text === 'string' ? record.text : '';
    }
    try {
      // Non-.tid body files: encoding matters for binary types
      if (!filePath.toLowerCase().endsWith('.tid')) {
        const extension = filePath.slice(filePath.lastIndexOf('.'));
        return this.#contentTypeRegistry.isBase64EncodedExtension(extension)
          ? await readBinaryFileAsBase64(filePath)
          : await readTextFile(filePath);
      }
      // .tid files are always UTF-8 with inline header
      const content = await readTextFile(filePath);
      const blankLineMatch = /\r?\n\r?\n/.exec(content);
      if (blankLineMatch !== null) {
        return content.substring(blankLineMatch.index + blankLineMatch[0].length);
      }
      return '';
    } catch (error) {
      console.warn(`loadTiddlerText "${title}": failed to read ${filePath}: ${(error as Error).message}`);
      return undefined;
    }
  }

  /**
   * Get wiki change observer
   * Watches filesystem for changes and emits change events
   */
  getWikiChangeObserver$() {
    return new Observable<IChangedTiddlers>((observer) => {
      let isWatching = true;
      const checkInterval = 3000;
      let timerId: ReturnType<typeof setTimeout> | undefined;

      const scheduleNextCheck = () => {
        timerId = setTimeout(() => void checkForChanges(), checkInterval);
      };

      const checkForChanges = async () => {
        if (!isWatching) return;

        try {
          const changedFiles = await gitDiffChangedFiles(this.#workspace);
          if (changedFiles.length > 0) {
            // Convert changed file paths to tiddler titles
            const changes: IChangedTiddlers = {};
            for (const changedFile of changedFiles) {
              // Derive tiddler title from file path
              for (const title of this.#titlesFromFilePath(changedFile.path)) {
                if (changedFile.type === 'delete') {
                  changes[title] = { deleted: true };
                } else {
                  changes[title] = { modified: true };
                }
              }
            }
            if (Object.keys(changes).length > 0) {
              observer.next(changes);
            }
          }
        } catch (error) {
          console.error('Error checking for changes:', error);
        }

        scheduleNextCheck();
      };

      void checkForChanges();

      return () => {
        isWatching = false;
        if (timerId !== undefined) {
          clearTimeout(timerId);
        }
      };
    });
  }

  /**
   * Derive tiddler titles from a file path, using either the reverse index
   * or the full workspace-relative path. The `relativePath` comes from
   * isomorphic-git's statusMatrix (relative to workspace root).
   */
  #titlesFromFilePath(relativePath: string): string[] {
    const absolutePath = `${toPlainPath(this.#workspace.wikiFolderLocation)}/${relativePath}`;
    const titles = new Set(this.#titleByFilePath.get(absolutePath));
    for (const [title, filePath] of this.#tiddlerFilePathByTitle) {
      const plainFilePath = toPlainPath(filePath);
      if (plainFilePath.endsWith(`/${relativePath}`) || plainFilePath === absolutePath) titles.add(title);
    }
    return [...titles];
  }

  #cacheRelatedChats(title: string, value: unknown): void {
    const ids = readRelatedChats(value);
    if (ids.length) this.#relatedChatsByTitle.set(title, ids);
    else this.#relatedChatsByTitle.delete(title);
  }

  searchTiddlerTitles(query: string, limit = 50): string[] {
    const normalized = query.trim().toLocaleLowerCase();
    return [...this.#tiddlerFilePathByTitle.keys()]
      .filter(title => !title.startsWith('$:/') && title.toLocaleLowerCase().includes(normalized))
      .sort((left, right) => left.localeCompare(right))
      .slice(0, Math.max(0, Math.min(limit, 100)));
  }

  getConversationBindings(conversationId: string): Array<{ title: string; isDefault: boolean }> {
    return [...this.#relatedChatsByTitle].flatMap(([title, ids]) => ids.includes(conversationId) ? [{ title, isDefault: ids[0] === conversationId }] : []);
  }

  async updateRelatedChats(title: string, conversationId: string, action: RelatedChatAction): Promise<string[]> {
    await this.indexReady;
    return this.#runExclusive(async () => {
      const filePath = this.#tiddlerFilePathByTitle.get(title);
      if (!filePath) throw new Error('note_not_found');
      if (this.#jsonContainerPaths.has(toPlainPath(filePath))) {
        const document = await this.#readJsonContainer(filePath);
        const entries = Array.isArray(document) ? document : [document];
        const existing = entries.find(item => isJsonTiddler(item) && item.title === title);
        if (!isJsonTiddler(existing)) throw new Error('note_not_found');
        const ids = changeRelatedChats(readRelatedChats(existing[RELATED_CHATS_FIELD]), conversationId, action);
        const updated = entries.map(entry => {
          if (!isJsonTiddler(entry) || entry.title !== title) return entry;
          const result = { ...entry };
          if (ids.length) result[RELATED_CHATS_FIELD] = stringifyRelatedChats(ids);
          else delete result['memeloop-relatedChats'];
          return result;
        });
        await writeTextFile(filePath, JSON.stringify(Array.isArray(document) ? updated : updated[0], null, 2));
        this.#cacheRelatedChats(title, ids);
        return ids;
      }
      const isTid = filePath.endsWith('.tid');
      const metadataPath = isTid ? filePath : `${filePath}.meta`;
      const content = await readTextFile(metadataPath);
      const divider = isTid ? /\r?\n\r?\n/.exec(content) : null;
      const header = divider ? content.slice(0, divider.index) : content;
      const fields = parseMetadataFile(header);
      if (fields.title !== title) throw new Error('note_source_title_mismatch');
      const ids = changeRelatedChats(readRelatedChats(fields[RELATED_CHATS_FIELD]), conversationId, action);
      const lines = header.split(/\r?\n/).filter(line => line.slice(0, line.indexOf(':')).trim() !== RELATED_CHATS_FIELD);
      if (ids.length) lines.push(`${RELATED_CHATS_FIELD}: ${stringifyRelatedChats(ids)}`);
      const newline = content.includes('\r\n') ? '\r\n' : '\n';
      const suffix = divider ? content.slice(divider.index) : '';
      await writeTextFile(metadataPath, lines.join(newline) + suffix);
      this.#cacheRelatedChats(title, ids);
      return ids;
    });
  }

  #registerFileTitle(filePath: string, title: string): void {
    const plainPath = toPlainPath(filePath);
    const titles = this.#titleByFilePath.get(plainPath) ?? new Set<string>();
    titles.add(title);
    this.#titleByFilePath.set(plainPath, titles);
  }

  #unregisterFileTitle(filePath: string, title: string): void {
    const plainPath = toPlainPath(filePath);
    const titles = this.#titleByFilePath.get(plainPath);
    titles?.delete(title);
    if (titles?.size === 0) this.#titleByFilePath.delete(plainPath);
  }

  async #indexJsonContainer(filePath: string, registerTitles = true): Promise<void> {
    const content = await readTextFile(filePath);
    let document: unknown;
    try {
      document = JSON.parse(content) as unknown;
    } catch {
      // Arbitrary JSON bodies are supported by the native loader too.
      return;
    }
    const records = Array.isArray(document) ? document.filter(isJsonTiddler) : isJsonTiddler(document) ? [document] : [];
    if (records.length === 0) return;
    this.#jsonContainerPaths.add(toPlainPath(filePath));
    if (!registerTitles) {
      for (const record of records) {
        if (toPlainPath(this.#tiddlerFilePathByTitle.get(record.title) ?? '') === toPlainPath(filePath)) {
          this.#cacheRelatedChats(record.title, record[RELATED_CHATS_FIELD]);
        }
      }
      return;
    }
    for (const record of records) {
      this.#tiddlerFilePathByTitle.set(record.title, filePath);
      this.#cacheRelatedChats(record.title, record[RELATED_CHATS_FIELD]);
      this.#registerFileTitle(filePath, record.title);
    }
  }

  async #readJsonContainer(filePath: string): Promise<Record<string, unknown> | unknown[]> {
    const document: unknown = JSON.parse(await readTextFile(filePath));
    if (!Array.isArray(document) && !isJsonTiddler(document)) {
      throw new Error(`JSON tiddler container changed format: ${toPlainPath(filePath)}`);
    }
    return document;
  }

  async #updateJsonContainer(filePath: string, title: string, fields?: Record<string, unknown>): Promise<void> {
    // Re-read inside the operation queue so consecutive updates retain siblings
    // and fields which were not present in the WebView's save payload.
    const document = await this.#readJsonContainer(filePath);
    const entries = Array.isArray(document) ? document : [document];
    if (!entries.some(entry => isJsonTiddler(entry) && entry.title === title)) {
      throw new Error(`JSON container no longer contains "${title}"`);
    }
    const updated = entries.flatMap(entry => {
      if (!isJsonTiddler(entry) || entry.title !== title) return [entry];
      return fields === undefined ? [] : [{ ...entry, ...fields, title }];
    });
    if (updated.length === 0) {
      // An empty array would be loaded as a new standalone JSON tiddler by
      // older native parsers. Remove the file only after its final member.
      await deleteFileWithEmptyParentsCleanup(filePath, this.#getCleanupStopDirectory(filePath));
      this.#jsonContainerPaths.delete(toPlainPath(filePath));
      return;
    }
    const result = Array.isArray(document) ? updated : updated[0];
    await writeTextFile(filePath, JSON.stringify(result, null, 2));
  }
}

function isJsonTiddler(value: unknown): value is Record<string, unknown> & { title: string } {
  return isNativeTiddlerRecord(value) && typeof value.title === 'string' && value.title.length > 0;
}

function isNativeTiddlerRecord(value: unknown): value is Record<string, unknown> & { title?: unknown; _filepath?: unknown } {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
