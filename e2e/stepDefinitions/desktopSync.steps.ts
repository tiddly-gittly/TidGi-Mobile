/**
 * Step definitions for mobile sync scenarios backed by the local mock server.
 *
 * Pre-conditions:
 *   - Mock TiddlyWiki server running on the host's LAN IP :5212 (auto-started by hooks.ts).
 *   - Device connected via USB and on the same Wi-Fi/LAN as the host (no adb reverse needed).
 */
import { Given, Then, When } from '@cucumber/cucumber';
import { execFileSync, execSync } from 'child_process';
import { by, device, element, waitFor } from 'detox';
import { readFileSync, writeFileSync } from 'fs';
import { ClientRequest, get as httpGet, IncomingMessage } from 'node:http';
import { get as httpsGet } from 'node:https';
import { tmpdir } from 'os';
import { join } from 'path';
import { getDesktopGitRunnerHitsPath, getMockServerAuthentication, getMockServerUrl, getTestWikiDirectory } from '../mock-server/setup';
import { diagnosticError, dismissBlockingAlert, isAlertShowing, waitForElement } from '../support/diagnostics';

const UI_TIMEOUT = 10_000;
const NETWORK_TIMEOUT = 120_000;
const APP_PACKAGE = 'ren.onetwo.tidgi.mobile.test';
const nonEmptyEnvironmentValue = (value: string | undefined): string | undefined => {
  const trimmedValue = value?.trim();
  return trimmedValue === undefined || trimmedValue.length === 0 ? undefined : trimmedValue;
};
const environment = process.env as Record<string, string | undefined>;
const realDesktopUrl = nonEmptyEnvironmentValue(environment.TIDGI_DESKTOP_URL);
const realDesktopQrJson = nonEmptyEnvironmentValue(environment.TIDGI_DESKTOP_QR_JSON);
// A multi-gigabyte workspace can spend more than ten minutes rebuilding its
// JGit index on a physical device after the archive has been extracted.
const IMPORT_TIMEOUT = realDesktopUrl === undefined ? NETWORK_TIMEOUT : 30 * 60_000;
const delay = (ms = 1_000) => new Promise<void>(resolve => setTimeout(resolve, ms));

function getUrl(url: string, callback: (response: IncomingMessage) => void): ClientRequest {
  return new URL(url).protocol === 'https:' ? httpsGet(url, callback) : httpGet(url, callback);
}

function adbKeyEvent(key: number): void {
  try {
    execSync(`adb shell input keyevent ${key}`, { stdio: 'ignore', timeout: 3_000 });
  } catch {
    // Non-fatal: Detox checks below will surface real navigation failures.
  }
}

// ── Background ────────────────────────────────────────────────────────────────
Given('the app is on the main menu screen', async () => {
  await waitForElement(by.id('main-menu-screen'), UI_TIMEOUT, 'main-menu-screen', 'visible');
  await delay(3_000);
});

async function navigateToImporterScreen(): Promise<void> {
  await device.disableSynchronization().catch((error) => {
    console.error('[E2E] disableSynchronization cleanup failed', error);
  });
  // MainMenu's bottom button opens CreateWorkspace with the desktop importer as the first tab,
  // which renders the Importer. This is the natural user flow for adding/importing a wiki.
  await element(by.id('create-workspace-button')).tap();
  await delay(2_000);
  await waitForElement(by.id('create-workspace-tab-desktop'), UI_TIMEOUT, 'create-workspace-tab-desktop');
  await waitForElement(by.id('importer-screen'), 10_000, 'importer-screen');
}

async function assertSyncServerReachable(): Promise<void> {
  const url = realDesktopUrl ?? getMockServerUrl();
  const mockAuthentication = getMockServerAuthentication();
  const statusCode = await new Promise<number>((resolve, reject) => {
    const request = realDesktopUrl === undefined
      ? httpGet(`${url}/status`, { headers: { [mockAuthentication.tokenAuthHeaderName]: mockAuthentication.tokenAuthHeaderValue } }, response => {
        response.resume();
        resolve(response.statusCode ?? 0);
      })
      : getUrl(`${url}/status`, response => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
    request.setTimeout(5_000, () => {
      request.destroy(new Error(`Timed out reaching ${url}/status`));
    });
    request.on('error', reject);
  });
  const isReachable = realDesktopUrl === undefined ? statusCode === 200 || statusCode === 204 : statusCode >= 200 && statusCode < 500;
  if (!isReachable) {
    throw new Error(`Sync server not reachable at ${url}/status (HTTP ${statusCode})`);
  }
}

async function enterSyncServerUrl(): Promise<void> {
  // Open the manual JSON configuration panel if it is not already open.
  try {
    await waitFor(element(by.id('toggle-manual-config-button'))).toExist().withTimeout(2_000);
    await element(by.id('toggle-manual-config-button')).tap();
    await delay(500);
  } catch {
    // Manual config area might already be visible.
  }

  await waitForElement(by.id('manual-json-input'), UI_TIMEOUT, 'manual-json-input');
  const url = realDesktopUrl ?? getMockServerUrl();
  const qrPayload = realDesktopUrl === undefined
    ? JSON.stringify({
      baseUrl: url,
      workspaceId: 'standalone',
      workspaceName: 'E2E Mock Wiki',
      useStandardGitProtocol: false,
      ...getMockServerAuthentication(),
    })
    : realDesktopQrJson ?? await new Promise<string>((resolve, reject) => {
      const request = getUrl(`${url}/tw-mobile-sync/git/mobile-sync-info`, response => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          if (response.statusCode !== 200) {
            reject(new Error(`Failed to fetch mobile sync info from ${url} (HTTP ${response.statusCode ?? 0})`));
            return;
          }
          resolve(Buffer.concat(chunks).toString('utf8'));
        });
      });
      request.setTimeout(10_000, () => {
        request.destroy(new Error(`Timed out fetching mobile sync info from ${url}`));
      });
      request.on('error', reject);
    });
  await element(by.id('manual-json-input')).clearText();
  await element(by.id('manual-json-input')).typeText(qrPayload);

  // Dismiss the keyboard so the confirm button becomes tappable.
  try {
    await device.pressBack();
  } catch {
    adbKeyEvent(4);
  }
  await delay(1_000);
}

async function tapImportWikiConfirmButton(): Promise<void> {
  await waitForElement(by.id('import-wiki-confirm-button'), UI_TIMEOUT, 'import-wiki-confirm-button');
  let isVisible = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await waitFor(element(by.id('import-wiki-confirm-button'))).toBeVisible().withTimeout(1_000);
      isVisible = true;
      break;
    } catch {
      // A real Desktop payload can include multiple sub-workspaces, pushing
      // the button below the physical device viewport. Detox scrollToEdge
      // repeatedly injects gestures on some JOYUI devices and can disconnect
      // UiAutomation, so use a bounded number of ordinary swipes instead.
      await element(by.id('importer-screen')).swipe('up', 'fast', 0.6);
      await delay(500);
    }
  }
  if (!isVisible) throw new Error('Import wiki confirm button did not become visible after scrolling');
  await element(by.id('import-wiki-confirm-button')).tap();
}

async function waitForImportSuccess(maxWaitMs = IMPORT_TIMEOUT): Promise<void> {
  const start = Date.now();
  const pollInterval = 1_500;

  while (Date.now() - start < maxWaitMs) {
    if (isAlertShowing() || dismissBlockingAlert()) {
      await delay(500);
      throw diagnosticError('import to complete, but an Alert/Error dialog appeared', Date.now() - start);
    }

    try {
      await waitFor(element(by.text('下一步'))).toBeVisible().withTimeout(pollInterval);
      return;
    } catch {
      // Keep polling while import is in progress.
    }
  }

  throw diagnosticError('下一步 (import success)', maxWaitMs);
}

async function navigateBackToMainMenuScreen(): Promise<void> {
  for (let index = 0; index < 15; index++) {
    try {
      await waitFor(element(by.id('main-menu-screen'))).toBeVisible().withTimeout(1_500);
      await device.disableSynchronization().catch((error) => {
        console.error('[E2E] disableSynchronization cleanup failed', error);
      });
      return;
    } catch {
      adbKeyEvent(4);
      await delay(1_500);
    }
  }
  await device.disableSynchronization().catch((error) => {
    console.error('[E2E] disableSynchronization cleanup failed', error);
  });
  await waitForElement(by.id('main-menu-screen'), 10_000, 'main-menu-screen after back navigation');
}

async function waitForImportedWikiInWorkspaceList(): Promise<void> {
  await navigateBackToMainMenuScreen();
  await delay(3_000);

  // Assert the workspace card itself. The sync button testID depends on
  // whether this workspace has already recorded a successful sync.
  const wikiId = getImportedWikiWorkspaceId();
  if (!wikiId) throw new Error('No imported wiki found in device storage.');
  await waitForElement(by.id(`workspace-item-${wikiId}`), 20_000, `workspace-item-${wikiId}`);
}

async function importFreshMockServerWiki(): Promise<void> {
  await navigateToImporterScreen();
  await assertSyncServerReachable();
  await enterSyncServerUrl();
  await tapImportWikiConfirmButton();
  await waitForImportSuccess();
  await waitForImportedWikiInWorkspaceList();
}

// ── Import ────────────────────────────────────────────────────────────────────
When('I navigate to the importer screen', { timeout: 60_000 }, async () => {
  await navigateToImporterScreen();
});

Then('I should see the importer screen', async () => {
  await waitForElement(by.id('importer-screen'), 30_000, 'importer-screen');
});

Then('the mock server is reachable', { timeout: 30_000 }, async () => {
  await assertSyncServerReachable();
});

When('I enter the mock server URL', async () => {
  await enterSyncServerUrl();
});

When('I tap the import wiki confirm button', async () => {
  await tapImportWikiConfirmButton();
});

Then('the import should complete successfully', { timeout: IMPORT_TIMEOUT + 30_000 }, async () => {
  await waitForImportSuccess();
});

Then('I should see the imported wiki in the workspace list', { timeout: 30_000 }, async () => {
  await waitForImportedWikiInWorkspaceList();
});

Given('a fresh mock server wiki is imported', { timeout: NETWORK_TIMEOUT + 90_000 }, async () => {
  await importFreshMockServerWiki();
});

// ── Open wiki ─────────────────────────────────────────────────────────────────
When('I tap the first wiki workspace', async () => {
  const wikiId = getImportedWikiWorkspaceId();
  if (wikiId) await element(by.id(`workspace-item-${wikiId}`)).tap();
  else throw new Error('No imported wiki found. Import a fresh mock server wiki in this scenario first.');
  await delay(2_000);
});

Then('I should see the wiki webview', { timeout: 60_000 }, async () => {
  await waitForElement(by.id('wiki-webview-screen'), 30_000, 'wiki-webview-screen');
});

async function tapImportedWikiWorkspace(): Promise<void> {
  const wikiId = getImportedWikiWorkspaceId();
  if (!wikiId) throw new Error('No imported wiki workspace found.');
  await element(by.id(`workspace-item-${wikiId}`)).tap();
  await delay(2_000);
}

async function waitForWikiWebView(): Promise<void> {
  await waitForElement(by.id('wiki-webview-screen'), 30_000, 'wiki-webview-screen');
}

async function createTiddlerViaWikiWebView(title: string): Promise<void> {
  await element(by.id('e2e-tiddler-title')).replaceText(title);
  await element(by.id('e2e-create-tiddler-button')).tap();
}

// ── Sync ──────────────────────────────────────────────────────────────────────
interface IPersistedWikiWorkspace {
  id?: string;
  isSubWiki?: boolean;
  mainWikiID?: string | null;
  name?: string;
  syncedServers?: Array<{ serverID?: string }>;
  type?: string;
  wikiFolderLocation?: string;
}

function readPersistedWikiWorkspaces(): IPersistedWikiWorkspace[] {
  const storagePath = `/data/data/${APP_PACKAGE}/files/persistStorage/wiki-storage`;
  const raw = execSync(`adb shell run-as ${APP_PACKAGE} cat ${storagePath}`, {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const parsed = JSON.parse(raw) as { state?: { workspaces?: IPersistedWikiWorkspace[] } };
  return parsed.state?.workspaces?.filter(workspace => workspace.type === 'wiki') ?? [];
}

function selectImportedWikiWorkspace(): IPersistedWikiWorkspace | undefined {
  const wikiList = readPersistedWikiWorkspaces();
  const hasSyncServer = (workspace: IPersistedWikiWorkspace): boolean =>
    workspace.syncedServers?.some(server => typeof server.serverID === 'string' && server.serverID.length > 0) === true;
  return wikiList.find(workspace => workspace.isSubWiki !== true && hasSyncServer(workspace)) ??
    wikiList.find(workspace => workspace.id === 'standalone') ??
    wikiList.find(hasSyncServer) ??
    wikiList[0];
}

function listWikiDirectoryIds(): string[] {
  const wikiRoot = `/data/data/${APP_PACKAGE}/files/wikis`;
  const raw = execSync(`adb shell run-as ${APP_PACKAGE} ls ${wikiRoot}`, {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'ignore'],
  }).trim();
  return raw.split(/\r?\n/).map(value => value.trim()).filter(value => value.length > 0);
}

function getImportedWikiWorkspaceId(): string | undefined {
  try {
    return selectImportedWikiWorkspace()?.id;
  } catch {
    const ids = listWikiDirectoryIds();
    return ids.find(id => id === 'standalone') ?? ids[0];
  }
}

function getImportedWikiWorkspacePath(): string {
  try {
    const importedWiki = selectImportedWikiWorkspace();
    if (typeof importedWiki?.wikiFolderLocation === 'string') {
      return importedWiki.wikiFolderLocation.replace(/^file:\/\//, '').replace(/\/$/, '');
    }
  } catch {
    // Fall back to the first wiki directory below.
  }

  const fallbackId = listWikiDirectoryIds()[0];
  if (!fallbackId) {
    throw new Error('No imported wiki workspace path found on device.');
  }
  return `/data/data/${APP_PACKAGE}/files/wikis/${fallbackId}`;
}

function getFirstImportedChildWorkspace(): IPersistedWikiWorkspace {
  const mainWorkspace = selectImportedWikiWorkspace();
  if (typeof mainWorkspace?.id !== 'string') {
    throw new Error('No imported main workspace found.');
  }
  const childWorkspace = readPersistedWikiWorkspaces().find(
    workspace =>
      workspace.isSubWiki === true &&
      workspace.mainWikiID === mainWorkspace.id &&
      typeof workspace.id === 'string' &&
      typeof workspace.wikiFolderLocation === 'string',
  );
  if (childWorkspace === undefined) {
    throw new Error(`No child workspace attached to ${mainWorkspace.id}.`);
  }
  return childWorkspace;
}

function writeMobileTiddlerViaAdb(wikiPath: string, tiddlerFilename: string, content: string): void {
  const devicePath = `${wikiPath}/tiddlers/${tiddlerFilename}`;
  const hostTemporary = join(tmpdir(), tiddlerFilename);
  const deviceTemporary = `/data/local/tmp/${tiddlerFilename}`;

  writeFileSync(hostTemporary, content, 'utf8');
  execFileSync('adb', ['push', hostTemporary, deviceTemporary], { stdio: 'ignore', timeout: 15_000 });
  execFileSync(
    'adb',
    ['shell', 'run-as', APP_PACKAGE, 'mkdir', '-p', `${wikiPath}/tiddlers`],
    { stdio: 'ignore', timeout: 15_000 },
  );
  execFileSync(
    'adb',
    ['shell', 'run-as', APP_PACKAGE, 'cp', deviceTemporary, devicePath],
    { stdio: 'ignore', timeout: 15_000 },
  );
}

Given('a test tiddler is written to the first wiki via adb', () => {
  const wikiPath = getImportedWikiWorkspacePath();
  const title = `E2E Sync ${Date.now()}`;
  const modified = new Date().toISOString();
  const tiddlerFileName = `${title.replace(/[^A-Za-z0-9]+/g, '_')}.tid`;
  const content = [
    `title: ${title}`,
    'type: text/vnd.tiddlywiki',
    `modified: ${modified}`,
    '',
    `Created by Detox adb step at ${new Date().toISOString()}.`,
  ].join('\n');

  writeMobileTiddlerViaAdb(wikiPath, tiddlerFileName, content);
});

Given('only the main workspace stores sync server configuration', () => {
  const mainWorkspace = selectImportedWikiWorkspace();
  if (typeof mainWorkspace?.id !== 'string' || (mainWorkspace.syncedServers?.length ?? 0) === 0) {
    throw new Error('The imported main workspace does not own sync server configuration.');
  }
  const configuredChildren = readPersistedWikiWorkspaces().filter(
    workspace =>
      workspace.isSubWiki === true &&
      workspace.mainWikiID === mainWorkspace.id &&
      (workspace.syncedServers?.length ?? 0) > 0,
  );
  if (configuredChildren.length > 0) {
    throw new Error(`Child workspaces unexpectedly contain sync configuration: ${configuredChildren.map(workspace => workspace.id).join(', ')}`);
  }
});

Given('a test tiddler is written to the first child workspace via adb', () => {
  const childWorkspace = getFirstImportedChildWorkspace();
  const wikiPath = childWorkspace.wikiFolderLocation!.replace(/^file:\/\//, '').replace(/\/$/, '');
  const title = `E2E Child Sync ${Date.now()}`;
  const modified = new Date().toISOString();
  const tiddlerFileName = `${title.replace(/[^A-Za-z0-9]+/g, '_')}.tid`;
  const content = [
    `title: ${title}`,
    'type: text/vnd.tiddlywiki',
    `modified: ${modified}`,
    '',
    `Created in child workspace by Detox at ${new Date().toISOString()}.`,
  ].join('\n');
  writeMobileTiddlerViaAdb(wikiPath, tiddlerFileName, content);
});

async function assertWorkspacePendingCount(workspaceID: string): Promise<void> {
  const countElement = element(by.id(`workspace-pending-count-${workspaceID}`));
  await waitFor(countElement).toBeVisible().withTimeout(120_000);
  const attributes = await countElement.getAttributes();
  const text = Array.isArray(attributes)
    ? undefined
    : (attributes as { label?: unknown; text?: unknown }).text ?? (attributes as { label?: unknown }).label;
  if (typeof text !== 'string' || !/[1-9]\d*↑/.test(text)) {
    throw new Error(`Expected workspace ${workspaceID} to show pending changes, received ${JSON.stringify(text)}.`);
  }
}

Then('the main workspace should show the child pending change', { timeout: 150_000 }, async () => {
  const mainWorkspace = selectImportedWikiWorkspace();
  if (typeof mainWorkspace?.id !== 'string') throw new Error('No imported main workspace found.');

  // Force the same focus transition that occurs after editing a wiki, without
  // opening commit history (which previously caused the count as a side effect).
  await element(by.id(`workspace-settings-icon-${mainWorkspace.id}`)).tap();
  await waitForElement(by.id('workspace-detail-screen'), 30_000, 'workspace-detail-screen');
  await pressBackAndWait();
  await waitForElement(by.id('main-menu-screen'), 30_000, 'main-menu-screen');
  await assertWorkspacePendingCount(mainWorkspace.id);
});

Then('the sub-workspace manager should immediately show the child pending change', { timeout: 150_000 }, async () => {
  const mainWorkspace = selectImportedWikiWorkspace();
  const childWorkspace = getFirstImportedChildWorkspace();
  if (typeof mainWorkspace?.id !== 'string' || typeof childWorkspace.id !== 'string') {
    throw new Error('Imported workspace relationship is incomplete.');
  }
  await element(by.id(`workspace-settings-icon-${mainWorkspace.id}`)).tap();
  await waitForElement(by.id('workspace-detail-screen'), 30_000, 'workspace-detail-screen');
  await openSubWikiManager();
  await assertWorkspacePendingCount(childWorkspace.id);
});

When('I return to the main menu and sync the main workspace', async () => {
  await pressBackAndWait();
  await waitForElement(by.id('workspace-detail-screen'), 30_000, 'workspace-detail-screen');
  await pressBackAndWait();
  await waitForElement(by.id('main-menu-screen'), 30_000, 'main-menu-screen');
  await tapSyncButtonForImportedWiki();
});

When('I tap the sync button for the first wiki workspace', async () => {
  await tapSyncButtonForImportedWiki();
});

async function tapSyncButtonForImportedWiki(): Promise<void> {
  const wikiId = getImportedWikiWorkspaceId();
  if (!wikiId) throw new Error('No wiki workspace found.');

  // The sync button testID changes based on previous sync state:
  //   sync-icon-button-{id}      → initial / never synced
  //   sync-result-success-{id}   → previous sync succeeded
  // We try the success ID first (common after @sync), then fall back.
  const possibleIds = [`sync-result-success-${wikiId}`, `sync-icon-button-${wikiId}`];
  let matchedId: string | undefined;
  for (const id of possibleIds) {
    try {
      await waitFor(element(by.id(id)))
        .toBeVisible()
        .whileElement(by.id('workspace-list'))
        .scroll(200, 'down');
      matchedId = id;
      break;
    } catch {
      // Try the next ID.
    }
  }
  if (!matchedId) {
    throw new Error(`Sync button for wiki ${wikiId} not found (tried ${possibleIds.join(', ')}).`);
  }
  await element(by.id(matchedId)).tap();

  // After tapping sync, immediately disable synchronization so a failure Alert
  // does not cause an "App seems idle" hang. Individual waits still work.
  await device.disableSynchronization().catch((error) => {
    console.error('[E2E] disableSynchronization cleanup failed', error);
  });
}

Then('the sync should complete successfully', { timeout: NETWORK_TIMEOUT + 30_000 }, async () => {
  await waitForSyncSuccess();
});

/**
 * Poll for sync completion while checking for blocking Alert dialogs.
 *
 * Detox's waitFor() blocks on RN idle; a sync-failure Alert prevents the app
 * from ever idling, turning the failure into an opaque "App seems idle" hang.
 * We therefore disable synchronization and poll the UI / Alert state instead.
 */
async function waitForSyncSuccess(maxWaitMs = NETWORK_TIMEOUT): Promise<void> {
  const wikiId = getImportedWikiWorkspaceId();
  if (!wikiId) throw new Error('No wiki workspace found.');

  const successId = `sync-result-success-${wikiId}`;
  const start = Date.now();
  const pollInterval = 1_500;

  while (Date.now() - start < maxWaitMs) {
    // A failure Alert is the most common cause of a stuck sync — fail fast.
    if (isAlertShowing() || dismissBlockingAlert()) {
      await delay(500);
      throw diagnosticError('sync to complete, but an Alert/Error dialog appeared', Date.now() - start);
    }

    try {
      await waitFor(element(by.id(successId))).toBeVisible().withTimeout(pollInterval);
      return;
    } catch {
      // Expected while sync is still in progress; keep polling.
    }
  }

  throw diagnosticError(successId, maxWaitMs);
}

Then('the workspace should have zero unsynced changes', { timeout: 10 * 60_000 }, async () => {
  await assertImportedWorkspacesHaveNoUnsyncedChanges();
});

async function assertCurrentWorkspaceHasNoUnsyncedChanges(workspace: IPersistedWikiWorkspace): Promise<void> {
  await waitForElement(by.id('workspace-detail-screen'), 30_000, 'workspace-detail-screen');
  await waitForElement(by.id('workspace-unsynced-count'), 120_000, 'workspace-unsynced-count');
  const attributes = await element(by.id('workspace-unsynced-count')).getAttributes();
  const countText = Array.isArray(attributes) ? undefined : (attributes as { text?: unknown }).text;
  if (typeof countText !== 'string' || !/^0(?:\s|$)/.test(countText)) {
    throw new Error(`Expected zero unsynced changes for ${workspace.name ?? workspace.id}, received ${JSON.stringify(countText)}`);
  }
}

async function pressBackAndWait(): Promise<void> {
  try {
    await device.pressBack();
  } catch {
    adbKeyEvent(4);
  }
  await delay();
}

async function openSubWikiManager(): Promise<void> {
  let isVisible = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await waitFor(element(by.id('workspace-subwiki-manager-button'))).toBeVisible().withTimeout(1_000);
      isVisible = true;
      break;
    } catch {
      await element(by.id('workspace-detail-screen')).swipe('up', 'fast', 0.5);
      await delay(500);
    }
  }
  if (!isVisible) throw new Error('Sub-wiki manager button did not become visible after scrolling');
  await element(by.id('workspace-subwiki-manager-button')).tap();
  await waitForElement(by.id('workspace-subwiki-manager-screen'), 30_000, 'workspace-subwiki-manager-screen');
}

async function assertImportedWorkspacesHaveNoUnsyncedChanges(): Promise<void> {
  const mainWiki = selectImportedWikiWorkspace();
  if (typeof mainWiki?.id !== 'string') throw new Error('No main wiki workspace found.');

  await element(by.id(`workspace-settings-icon-${mainWiki.id}`)).tap();
  await assertCurrentWorkspaceHasNoUnsyncedChanges(mainWiki);

  const subWikis = readPersistedWikiWorkspaces().filter(
    workspace => workspace.isSubWiki === true && workspace.mainWikiID === mainWiki.id && typeof workspace.id === 'string',
  );
  if (subWikis.length > 0) {
    await openSubWikiManager();
    for (const subWiki of subWikis) {
      const settingsIcon = element(by.id(`workspace-settings-icon-${subWiki.id}`));
      await waitFor(settingsIcon)
        .toBeVisible()
        .whileElement(by.id('workspace-list'))
        .scroll(200, 'down');
      await settingsIcon.tap();
      await assertCurrentWorkspaceHasNoUnsyncedChanges(subWiki);
      await pressBackAndWait();
      await waitForElement(by.id('workspace-subwiki-manager-screen'), 30_000, 'workspace-subwiki-manager-screen');
    }
    await pressBackAndWait();
  }
  await pressBackAndWait();
}

Then('the mock server git working tree contains {string}', { timeout: 10_000 }, (expectedName: string) => {
  assertMockServerGitWorkingTreeContains(expectedName);
});

function assertMockServerGitWorkingTreeContains(expectedName: string): void {
  const repoPath = getTestWikiDirectory();
  const stdout = execSync(
    `git -C "${repoPath}" ls-files tiddlers/`,
    { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] },
  );
  const match = stdout.split(/\r?\n/).some(line =>
    line.includes(expectedName) ||
    // TW5 filesystem adapter lowercases spaces and appends `.meta` for binary tiddlers.
    line.toLowerCase().replace(/ /g, '_').includes(expectedName.toLowerCase().replace(/ /g, '_'))
  );
  if (!match) {
    throw new Error(
      `Expected mock server working tree to contain a tiddler matching "${expectedName}". ` +
        `Git tracked files:\n${stdout}`,
    );
  }
}

function readDesktopGitRunnerHits(): Partial<Record<string, number>> {
  const raw = readFileSync(getDesktopGitRunnerHitsPath(), 'utf8');
  const parsedHits: unknown = JSON.parse(raw);
  if (typeof parsedHits !== 'object' || parsedHits === null) {
    throw new Error(`Desktop git runner hit counters were not an object: ${raw}`);
  }
  return Object.fromEntries(
    Object.entries(parsedHits).filter((entry): entry is [string, number] => typeof entry[1] === 'number'),
  );
}

Then('the mock server desktop git runner should be used', () => {
  const hits = readDesktopGitRunnerHits();
  const runnerUsageCount = (hits.runGitCommand ?? 0) + (hits.getBundledGitBinaryPath ?? 0);
  if (runnerUsageCount <= 0) {
    throw new Error(`Expected desktop git runner to be used, but hit counters were ${JSON.stringify(hits)}`);
  }
});

Given('the imported mock server wiki has a synced tiddler {string} in shared history', { timeout: NETWORK_TIMEOUT + 90_000 }, async (title: string) => {
  await tapImportedWikiWorkspace();
  await waitForWikiWebView();
  await delay(15_000);
  await createTiddlerViaWikiWebView(title);
  await delay(10_000);
  await navigateBackToMainMenuScreen();
  await delay(5_000);
  await tapSyncButtonForImportedWiki();
  await waitForSyncSuccess();
  await assertImportedWorkspacesHaveNoUnsyncedChanges();
  assertMockServerGitWorkingTreeContains(title);
});
