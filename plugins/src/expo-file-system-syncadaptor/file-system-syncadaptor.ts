import type { Logger } from '$:/core/modules/utils/logger.js';
import debounce from 'lodash/debounce';
import type { IChangedTiddlers, ITiddlerFields, Syncer, Tiddler, Wiki } from 'tiddlywiki';
import type { AppDataService } from '../../../src/services/AppDataService/index.js';
import type { GitBackgroundSyncService } from '../../../src/services/BackgroundSyncService/index.js';
import type { NativeService } from '../../../src/services/NativeService/index.js';
import type { WikiHookService } from '../../../src/services/WikiHookService/index.js';
import type { FileSystemWikiStorageService as WikiStorageService } from '../../../src/services/WikiStorageService/FileSystemWikiStorageService.js';

type ISyncAdaptorGetStatusCallback = (error: Error | null, isLoggedIn?: boolean, username?: string, isReadOnly?: boolean, isAnonymous?: boolean) => void;
// type ISyncAdaptorGetTiddlersJSONCallback = (error: Error | null, tiddler?: Array<Omit<ITiddlerFields, 'text'>>) => void;
type ISyncAdaptorPutTiddlersCallback = (error: Error | null | string, etag?: {
  bag: string;
  filepath?: string;
}, version?: string) => void;
type ISyncAdaptorLoadTiddlerCallback = (error: Error | null, tiddler?: ITiddlerFields) => void;
type ISyncAdaptorDeleteTiddlerCallback = (error: Error | null, adaptorInfo?: { bag?: string; filepath?: string } | null) => void;

interface IRelatedWorkspaceRoutingConfig {
  fileSystemPathFilter: string | null;
  fileSystemPathFilterEnable: boolean;
  id: string;
  includeTagTree: boolean;
  isSubWiki: boolean;
  mainWikiID: string | null;
  name: string;
  order: number;
  tagNames: string[];
}

declare global {
  interface Window {
    isInTidGi?: boolean;
    service?: {
      appDataService: AppDataService;
      backgroundSyncService: GitBackgroundSyncService;
      nativeService: NativeService;
      wikiHookService: WikiHookService;
      wikiStorageService: WikiStorageService;
    };
  }
}

interface MobileSyncerCapabilities {
  getSyncedTiddlers: (source?: unknown) => string[];
  processTaskQueue: () => void;
}

/**
 * Older TiddlyWiki builds can expose a partial syncer during boot. Keep the
 * temporary monkey-patch behind an explicit capability check so a missing
 * method cannot turn into an untyped property write or a broken boot.
 */
function getMobileSyncerCapabilities(syncer: Syncer): MobileSyncerCapabilities | undefined {
  if (typeof syncer.getSyncedTiddlers !== 'function' || typeof syncer.processTaskQueue !== 'function') {
    return undefined;
  }
  return {
    // Capture the original methods before replacing them during boot. A forwarding
    // closure would call the replacement (itself after restoration) recursively.
    getSyncedTiddlers: syncer.getSyncedTiddlers.bind(syncer),
    processTaskQueue: syncer.processTaskQueue.bind(syncer),
  };
}

class TidGiMobileFileSystemSyncAdaptor {
  name = 'tidgi-mobile-fs';
  supportsLazyLoading = true;
  wiki: Wiki;
  hasStatus: boolean;
  logger: Logger;
  isLoggedIn: boolean;
  isAnonymous: boolean;
  isReadOnly: boolean;
  logoutIsAvailable: boolean;
  wikiStorageService: WikiStorageService;
  workspaceID: string;
  recipe?: string;
  tiddlersToNotSave: string[];
  routingConfigCache?: {
    fetchedAt: number;
    items: IRelatedWorkspaceRoutingConfig[];
  };

  constructor(options: { wiki: Wiki }) {
    if (window.service?.wikiStorageService === undefined) {
      throw new Error("TidGi-Mobile wikiStorageService is undefined, can't load wiki.");
    }
    this.wikiStorageService = window.service.wikiStorageService;
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- runtime guard: window.meta may not be injected yet
    if (window.meta?.()?.workspaceID === undefined) {
      throw new Error("TidGi-Mobile workspaceID is undefined, can't load wiki.");
    }
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- runtime guard
    this.workspaceID = window.meta?.()?.workspaceID;
    this.wiki = options.wiki;
    this.hasStatus = false;
    this.isAnonymous = false;
    this.logger = new $tw.utils.Logger('TidGiMobileFileSystemSyncAdaptor');
    this.isLoggedIn = false;
    this.isReadOnly = false;
    this.logoutIsAvailable = true;

    this.tiddlersToNotSave = $tw.utils.parseStringArray(this.wiki.getTiddlerText('$:/plugins/linonetwo/expo-file-system-syncadaptor/TiddlersToNotSave') ?? '');
    // React-Native don't have fs monitor, so no SSE on mobile
    // this.setupSSE();
    // Note: configSyncer() is deferred to getStatus() because $tw.syncer
    // is not yet available during syncer constructor → syncadaptor constructor.
  }

  setupSSE() {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- runtime: may not be available on all platforms
    if (this.wikiStorageService.getWikiChangeObserver$ === undefined) {
      console.error("getWikiChangeObserver$ is undefined in wikiStorageService, can't subscribe to server changes.");
      return;
    }
    const debouncedSync = debounce(() => {
      if ($tw.syncer === undefined) {
        return;
      }
      $tw.syncer.syncFromServer();
      this.clearUpdatedTiddlers();
    }, 500);
    this.logger.log('setupSSE');

    // After SSE is enabled, we can disable polling and else things that related to syncer. (build up complexer behavior with syncer.)
    this.configSyncer();

    this.wikiStorageService.getWikiChangeObserver$().subscribe((change: IChangedTiddlers) => {
      // `$tw.syncer.syncFromServer` calling `this.getUpdatedTiddlers`, so we need to update `this.updatedTiddlers` before it do so. See `core/modules/syncer.js` in the core
      Object.keys(change).forEach(title => {
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- runtime: change[title] may be falsy
        if (!change[title]) {
          return;
        }
        if (change[title].deleted && !this.recentUpdatedTiddlersFromClient.deletions.includes(title)) {
          this.updatedTiddlers.deletions.push(title);
        } else if (change[title].modified && !this.recentUpdatedTiddlersFromClient.modifications.includes(title)) {
          this.updatedTiddlers.modifications.push(title);
        }
      });
      debouncedSync();
    });
  }

  updatedTiddlers: { deletions: string[]; modifications: string[] } = {
    // use $:/StoryList to trigger a initial sync, otherwise it won't do lazy load for Index tiddler after init, don't know why, maybe because we disabled the polling by changing pollTimerInterval.
    modifications: [],
    deletions: [],
  };

  /**
   * We will get echo from the server, for these tiddler changes caused by the client, we remove them from the `updatedTiddlers` so that the client won't get them again from server, which will usually get outdated tiddler (lack 1 or 2 words that user just typed).
   */
  recentUpdatedTiddlersFromClient: { deletions: string[]; modifications: string[] } = {
    modifications: [],
    deletions: [],
  };

  /**
   * Add a title as lock to prevent sse echo back. This will auto clear the lock after 2s (this number still needs testing).
   * And it only clear one title after 2s, so if you add the same title rapidly, it will prevent sse echo after 2s of last operation, which can prevent last echo, which is what we want.
   */
  addRecentUpdatedTiddlersFromClient(type: 'modifications' | 'deletions', title: string) {
    this.recentUpdatedTiddlersFromClient[type].push(title);
    setTimeout(() => {
      const index = this.recentUpdatedTiddlersFromClient[type].indexOf(title);
      if (index !== -1) {
        this.recentUpdatedTiddlersFromClient[type].splice(index, 1);
      }
    }, 2000);
  }

  clearUpdatedTiddlers() {
    this.updatedTiddlers = {
      modifications: [],
      deletions: [],
    };
  }

  private configSyncer() {
    if ($tw.syncer === undefined) {
      this.logger.log('configSyncer deferred — $tw.syncer not yet available, retrying in 500ms');
      setTimeout(() => this.configSyncer(), 500);
      return;
    }
    const syncer = $tw.syncer;
    this.syncerConfigured = true;
    this.logger.log('configSyncer: disabling polling, increasing throttle');
    // Disable polling — mobile uses SSE or manual sync only
    syncer.pollTimerInterval = 2_147_483_647;
    // Increase the throttle interval for saving tasks.
    // Default is 1000ms; on mobile with IPC overhead, 2s is more appropriate.
    // This reduces how often getSyncedTiddlers (O(n) filter) runs.
    syncer.throttleInterval = 2000;
    // Increase task timer interval to reduce CPU usage during bulk changes
    syncer.taskTimerInterval = 2000;

    // Suppress syncer during boot phase to prevent O(n²) behavior.
    // The syncer's wiki "change" handler calls getSyncedTiddlers (O(n) filter)
    // for EVERY change event. During boot, thousands of tiddlers are streamed
    // in, each firing a change event → O(n) * O(n) = O(n²) total.
    // We patch BOTH getSyncedTiddlers AND processTaskQueue to no-op during boot.
    if (!this._bootPhaseComplete) {
      const syncerCapabilities = getMobileSyncerCapabilities(syncer);
      if (syncerCapabilities === undefined) {
        this.logger.alert('configSyncer: required syncer capabilities are unavailable');
        return;
      }
      const originalProcessTaskQueue = syncerCapabilities.processTaskQueue;
      const originalGetSyncedTiddlers = syncerCapabilities.getSyncedTiddlers;
      syncer.processTaskQueue = () => {
        if (!this._bootPhaseComplete) return;
        originalProcessTaskQueue();
      };
      // getSyncedTiddlers is the expensive O(n) call — skip it during boot
      syncer.getSyncedTiddlers = (source?: unknown) => {
        if (!this._bootPhaseComplete) return [];
        return originalGetSyncedTiddlers(source);
      };
      // Mark boot complete after a delay — by then initial tiddler streaming
      // and readTiddlerInfo should be done.
      setTimeout(() => {
        this._bootPhaseComplete = true;
        this.logger.log('configSyncer: boot phase complete, syncer fully enabled');
        // Restore originals
        syncer.processTaskQueue = originalProcessTaskQueue;
        syncer.getSyncedTiddlers = originalGetSyncedTiddlers;
        // Re-read tiddler info now that all tiddlers are loaded, then process queue
        syncer.readTiddlerInfo();
        syncer.processTaskQueue();
      }, 10_000);
    }
  }

  getUpdatedTiddlers(_syncer: Syncer, callback: (error: Error | null | undefined, changes: { deletions: string[]; modifications: string[] }) => void): void {
    this.logger.log(`getUpdatedTiddlers del=${this.updatedTiddlers.deletions.length} mod=${this.updatedTiddlers.modifications.length}`);
    callback(null, this.updatedTiddlers);
  }

  setLoggerSaveBuffer(loggerForSaving: Logger) {
    this.logger.setSaveBuffer?.(loggerForSaving);
  }

  isReady() {
    // We ipc sync adaptor is always ready to work! (Otherwise this will be false for first lazy-load event.) Seems first lazy load happened before the first status ipc call returns.
    return true;
  }

  /**
   * Local filepath cache — mirrors desktop's `boot.files` for filepath info.
   *
   * The IPC proxy makes `getTrackedTiddlerFilePath()` async, but TiddlyWiki's
   * syncer calls `getTiddlerInfo()` synchronously. So we maintain a local cache:
   * - Updated after each successful `saveTiddler()` (where we can `await`)
   * - Consulted by `getTiddlerInfo()` (sync) and `deleteTiddler()` (async)
   */
  private filePathCache = new Map<string, string>();

  getTiddlerInfo(tiddler: Tiddler) {
    // Return from local cache — synchronous, no IPC.
    // If we don't have a cached path yet (tiddler loaded before our first save),
    // that's OK — the storage service's own registry is the fallback for delete.
    return {
      bag: tiddler.fields.bag,
      filepath: this.filePathCache.get(tiddler.fields.title),
    };
  }

  getTiddlerRevision(title: string) {
    const tiddler = this.wiki.getTiddler(title);
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- runtime
    return tiddler?.fields?.revision;
  }

  /**
   * Get the current status of the TiddlyWeb connection
   */
  private syncerConfigured = false;
  private _bootPhaseComplete = false;

  async getStatus(callback?: ISyncAdaptorGetStatusCallback) {
    this.logger.log('Getting status');
    // Configure syncer here because $tw.syncer is not yet available during our constructor
    if (!this.syncerConfigured) {
      this.configSyncer();
    }
    try {
      // Sync the full runtime content type registry from the WebView to the native
      // storage layer. The build-time static table only contains types from TW's
      // empty edition; plugins like tw-whiteboard register additional types such as
      // application/vnd.tldraw+json at boot. Without this sync, the native layer
      // would fallback unknown types to .tid and corrupt plugin files on save.
      if (typeof this.wikiStorageService.registerContentTypeInfo === 'function') {
        this.wikiStorageService.registerContentTypeInfo($tw.config.contentTypeInfo);
      }
      const status = await this.wikiStorageService.getStatus();
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- runtime: IPC may return undefined even though type says otherwise
      if (status === undefined) {
        throw new Error('No status returned from callWikiIpcServerRoute getStatus');
      }
      this.hasStatus = true;
      // Record the recipe
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- runtime: status.space may be undefined
      this.recipe = status.space?.recipe;
      // Check if we're logged in
      this.isLoggedIn = status.username !== 'GUEST';
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- runtime: JSON may omit these boolean fields
      this.isReadOnly = status.read_only ?? false;
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- runtime: JSON may omit these boolean fields
      this.isAnonymous = status.anonymous ?? false;
      // this.logoutIsAvailable = 'logout_is_available' in status ? !!status.logout_is_available : true;

      callback?.(null, this.isLoggedIn, status.username, this.isReadOnly, this.isAnonymous);
    } catch (error) {
      callback?.(error as Error);
    }
  }

  /**
   * Get an array of skinny tiddler fields from the server
   * But HTML wiki already have all skinny tiddlers, so omit this. If this is necessary, maybe need mobile-sync plugin provide this, and store in asyncStorage, then provided here.
   */
  // async getSkinnyTiddlers(callback: ISyncAdaptorGetTiddlersJSONCallback) {
  // }

  /*
  Save a tiddler and invoke the callback with (err,adaptorInfo,revision)
  */
  async saveTiddler(tiddler: Tiddler, callback: ISyncAdaptorPutTiddlersCallback, _options?: unknown) {
    if (this.isReadOnly) {
      callback(null);
      return;
    }
    try {
      // Similar to https://github.com/TiddlyWiki/TiddlyWiki5/blob/master/core/modules/server/routes/put-tiddler.js#L36 but we just stop saving, and wait for lazy-load on client to complete, and let client to save again later.
      if (tiddler.fields._is_skinny) {
        callback(null);
        return;
      }
      const title = tiddler.fields.title;
      if (this.tiddlersToNotSave.includes(title)) {
        this.logger.log(`Ignore saveTiddler ${title}, config in TiddlersToNotSave`);
        // if not calling callback in sync adaptor, will cause it waiting forever
        callback(null);
        return;
      }
      this.logger.log(`saveTiddler ${title}`);
      this.addRecentUpdatedTiddlersFromClient('modifications', title);
      const targetWorkspaceId = await this.routeTiddlerToWorkspace(tiddler);
      this.logger.log(`saveTiddler routing title=${title} workspace=${targetWorkspaceId}`);
      const etag = await this.wikiStorageService.saveTiddler(title, tiddler.getFieldStrings(), targetWorkspaceId);
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- runtime: IPC may return undefined
      if (etag === undefined) {
        callback(new Error('Response from server is missing required `etag` header'));
      } else {
        const etagInfo = this.parseEtag(etag);
        if (etagInfo === undefined) {
          callback(new Error(`Response from server etag header failed to parsed from ${etag}`));
        } else {
          // getTrackedTiddlerFilePath goes through PostMessageCat IPC so it
          // returns a Promise at runtime, even though TypeScript types it sync.
          // eslint-disable-next-line @typescript-eslint/await-thenable
          const trackedFilePath = await this.wikiStorageService.getTrackedTiddlerFilePath(title);
          // Update local cache so getTiddlerInfo (sync) has the filepath
          if (typeof trackedFilePath === 'string' && trackedFilePath.length > 0) {
            this.filePathCache.set(title, trackedFilePath);
          }
          this.logger.log(`saveTiddler tracked path title=${title} file=${trackedFilePath} workspace=${targetWorkspaceId}`);
          // Invoke the callback
          callback(null, {
            bag: etagInfo.bag,
            filepath: trackedFilePath,
          }, etagInfo.revision);
        }
      }
    } catch (error) {
      // saveTiddler callback is required by TiddlyWiki interface but may be a no-op at runtime
      callback(error as Error);
    }
  }

  /**
   * Load a tiddler and invoke the callback with (err,tiddlerFields)
   * Need a tiddler with `_is_skinny: ""` to trigger this.
   */
  async loadTiddler(title: string, callback?: ISyncAdaptorLoadTiddlerCallback) {
    this.logger.log(`loadTiddler ${title}`);
    try {
      const tiddler = this.wiki.getTiddler(title);
      if (tiddler === undefined) {
        throw new Error(`Tiddler "${title}" not exist`);
      }
      const tiddlerText = await this.wikiStorageService.loadTiddlerText(title);
      const tiddlerFields: ITiddlerFields = {
        ...tiddler.fields,

        text: tiddlerText ?? '',
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- runtime
        type: tiddler.fields.type ?? 'text/vnd.tiddlywiki',
        _is_skinny: undefined,
        revision: undefined,
        bag: undefined,
      };

      // only add revision if it > 0 or exists

      // if (this.wiki.getChangeCount(title)) {
      //   tiddlerFields.revision = String(this.wiki.getChangeCount(title));
      // }
      callback?.(null, tiddlerFields);
    } catch (error) {
      callback?.(error as Error);
    }
  }

  /**
   * Delete a tiddler and invoke the callback with (err)
   *
   * Desktop logic (FileSystemAdaptor.ts):
   *   const fileInfo = this.boot.files[title];
   *   if (!fileInfo) { callback(null, null); return; }  // nothing to delete
   *   $tw.utils.deleteTiddlerFile(fileInfo, ...);
   *
   * We mirror that: pass whatever filepath we have to the storage service,
   * which will try to find and delete the file.  If the file doesn't exist
   * (e.g. a draft that was only in memory) the storage service returns
   * success, and we do the same.
   */
  async deleteTiddler(title: string, callback: ISyncAdaptorDeleteTiddlerCallback, options?: { tiddlerInfo?: { adaptorInfo?: { bag?: string; filepath?: string } } }) {
    if (this.isReadOnly) {
      callback(null);
      return;
    }
    this.logger.log('deleteTiddler', title);
    try {
      this.addRecentUpdatedTiddlersFromClient('deletions', title);

      // Resolve filepath from multiple sources, in priority order:
      //   1. Our local filePathCache (set by previous saveTiddler)
      //   2. options.tiddlerInfo.adaptorInfo.filepath (from syncer, only if string)
      //   3. undefined (let storage service use its own registry)
      const cachedPath = this.filePathCache.get(title);
      const optionsPath = options?.tiddlerInfo?.adaptorInfo?.filepath;
      const resolvedFilePath = cachedPath ??
        (typeof optionsPath === 'string' && optionsPath.length > 0 ? optionsPath : undefined);

      this.logger.log('deleteTiddler paths', {
        cachedPath,
        optionsFilePath: typeof optionsPath === 'string' ? optionsPath : `(${typeof optionsPath})`,
        resolvedFilePath,
        title,
      });

      await this.wikiStorageService.deleteTiddler(title, resolvedFilePath);
      this.filePathCache.delete(title);
      this.logger.log('deleteTiddler done', title);
      callback(null, null);
    } catch (error) {
      this.logger.log('deleteTiddler failed', {
        error: (error as Error).message,
        stack: (error as Error).stack,
        title,
      });
      callback(error as Error);
    }
  }

  /*
  Split a TiddlyWeb Etag into its constituent parts. For example:

  ```
  "system-images_public/unsyncedIcon/946151:9f11c278ccde3a3149f339f4a1db80dd4369fc04"
  ```

  Note that the value includes the opening and closing double quotes.

  The parts are:

  ```
  <bag>/<title>/<revision>:<hash>
  ```
  */
  parseEtag(etag: string) {
    const firstSlash = etag.indexOf('/');
    const lastSlash = etag.lastIndexOf('/');
    const colon = etag.lastIndexOf(':');
    if (!(firstSlash === -1 || lastSlash === -1 || colon === -1)) {
      return {
        bag: $tw.utils.decodeURIComponentSafe(etag.substring(1, firstSlash)),
        title: $tw.utils.decodeURIComponentSafe(etag.substring(firstSlash + 1, lastSlash)),
        revision: etag.substring(lastSlash + 1, colon),
      };
    }
  }

  async getRoutingConfigs(): Promise<IRelatedWorkspaceRoutingConfig[]> {
    const cacheTTL = 2000;
    if (this.routingConfigCache && Date.now() - this.routingConfigCache.fetchedAt < cacheTTL) {
      return this.routingConfigCache.items;
    }

    if (typeof this.wikiStorageService.getRelatedWorkspacesRoutingConfig !== 'function') {
      return [];
    }

    const configs = await this.wikiStorageService.getRelatedWorkspacesRoutingConfig() as IRelatedWorkspaceRoutingConfig[];
    this.routingConfigCache = {
      fetchedAt: Date.now(),
      items: Array.isArray(configs) ? configs : [],
    };
    return this.routingConfigCache.items;
  }

  getTiddlerTags(tiddler: Tiddler): string[] {
    const rawTags = tiddler.fields.tags;
    if (Array.isArray(rawTags)) {
      return rawTags.filter((tag): tag is string => typeof tag === 'string');
    }
    if (typeof rawTags === 'string') {
      return $tw.utils.parseStringArray(rawTags);
    }
    return [];
  }

  matchesDirectTag(tiddlerTitle: string, tiddlerTags: string[], workspaceTagNames: string[]): boolean {
    if (workspaceTagNames.length === 0) {
      return false;
    }
    const hasMatchingTag = workspaceTagNames.some(tagName => tiddlerTags.includes(tagName));
    const isTitleATagName = workspaceTagNames.includes(tiddlerTitle);
    return hasMatchingTag || isTitleATagName;
  }

  matchesTagTree(tiddlerTitle: string, workspaceTagNames: string[]): boolean {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- runtime: TW widget may not be available
    if (!$tw.rootWidget?.makeFakeWidgetWithVariables) {
      return false;
    }
    for (const tagName of workspaceTagNames) {
      const result = this.wiki.filterTiddlers(
        '[in-tagtree-of:inclusive<tagName>]',
        $tw.rootWidget.makeFakeWidgetWithVariables({ tagName }),
        this.wiki.makeTiddlerIterator([tiddlerTitle]),
      );
      if (result.length > 0) {
        return true;
      }
    }
    return false;
  }

  matchesCustomFilter(tiddlerTitle: string, filterExpression: string): boolean {
    const filters = filterExpression
      .split('\n')
      .map(filter => filter.trim())
      .filter(filter => filter.length > 0);

    for (const filter of filters) {
      const result = this.wiki.filterTiddlers(filter, undefined, this.wiki.makeTiddlerIterator([tiddlerTitle]));
      if (result.length > 0) {
        return true;
      }
    }
    return false;
  }

  async routeTiddlerToWorkspace(tiddler: Tiddler): Promise<string | undefined> {
    const routingConfigs = await this.getRoutingConfigs();
    if (routingConfigs.length === 0) {
      return undefined;
    }

    const sortedConfigs = [...routingConfigs].sort((workspaceA, workspaceB) => workspaceA.order - workspaceB.order);
    const tiddlerTitle = tiddler.fields.title;
    let tiddlerTags = this.getTiddlerTags(tiddler);

    // For draft tiddlers, merge tags from the original tiddler.
    // This ensures drafts are saved to the same sub-wiki as their target,
    // matching desktop's getTiddlerFileInfo behavior.
    const draftOf = tiddler.fields['draft.of'];
    if (draftOf && typeof draftOf === 'string') {
      const originalTiddler = this.wiki.getTiddler(draftOf);
      if (originalTiddler) {
        const originalTags = this.getTiddlerTags(originalTiddler);
        tiddlerTags = [...new Set([...tiddlerTags, ...originalTags])];
      }
    }

    for (const workspaceConfig of sortedConfigs) {
      if (this.matchesDirectTag(tiddlerTitle, tiddlerTags, workspaceConfig.tagNames)) {
        this.logger.log(`routeTiddlerToWorkspace matched direct tag title=${tiddlerTitle} workspace=${workspaceConfig.id}`);
        return workspaceConfig.id;
      }

      if (workspaceConfig.includeTagTree && workspaceConfig.tagNames.length > 0) {
        if (this.matchesTagTree(tiddlerTitle, workspaceConfig.tagNames)) {
          this.logger.log(`routeTiddlerToWorkspace matched tag tree title=${tiddlerTitle} workspace=${workspaceConfig.id}`);
          return workspaceConfig.id;
        }
      }

      if (workspaceConfig.fileSystemPathFilterEnable && typeof workspaceConfig.fileSystemPathFilter === 'string' && workspaceConfig.fileSystemPathFilter.length > 0) {
        if (this.matchesCustomFilter(tiddlerTitle, workspaceConfig.fileSystemPathFilter)) {
          this.logger.log(`routeTiddlerToWorkspace matched custom filter title=${tiddlerTitle} workspace=${workspaceConfig.id}`);
          return workspaceConfig.id;
        }
      }
    }

    const fallbackWorkspaceId = sortedConfigs.find(workspaceConfig => !workspaceConfig.isSubWiki)?.id;
    this.logger.log(`routeTiddlerToWorkspace defaulted to main workspace title=${tiddlerTitle} workspace=${fallbackWorkspaceId}`);
    return fallbackWorkspaceId;
  }
}

declare var exports: {
  adaptorClass: typeof TidGiMobileFileSystemSyncAdaptor;
};

if ($tw.browser && typeof window !== 'undefined') {
  const isInTidGi = typeof document !== 'undefined' && window.isInTidGi;
  const servicesExposed = Boolean(window.service?.wikiStorageService);
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- runtime: window.meta may not be injected when module loads
  const hasWorkspaceIDinMeta = Boolean(window.meta?.()?.workspaceID);
  if (isInTidGi && servicesExposed && hasWorkspaceIDinMeta) {
    exports.adaptorClass = TidGiMobileFileSystemSyncAdaptor;
  }
}
