/**
 * Smoke test step definitions.
 * No desktop connection required — purely tests app launch and navigation.
 */

import { Given, Then, When } from '@cucumber/cucumber';
import { by, device, element, expect as detoxExpect } from 'detox';
import { waitForElement } from '../support/diagnostics';

const UI_TIMEOUT = 10_000;

// ── App launch ────────────────────────────────────────────────────────────────

Given('the app has launched', async () => {
  // hooks.ts already launches the app; just wait for the root screen.
  await waitFor(element(by.id('main-menu-screen')))
    .toBeVisible()
    .withTimeout(20_000);
});

// ── Main menu assertions ──────────────────────────────────────────────────────

Then('I should see the main menu screen', async () => {
  await waitFor(element(by.id('main-menu-screen')))
    .toBeVisible()
    .withTimeout(UI_TIMEOUT);
});

Then('I should see the create workspace button', async () => {
  // "添加工作区" button — match by accessibilityLabel (content-desc on Android).
  await detoxExpect(element(by.label('添加工作区'))).toBeVisible();
});

Then('I should see the settings icon', async () => {
  await detoxExpect(element(by.id('settings-icon-button'))).toBeVisible();
});

// ── Navigation steps ──────────────────────────────────────────────────────────

When('I tap the settings icon', async () => {
  await element(by.id('settings-icon-button')).tap();
  await waitForElement(by.id('config-screen'), UI_TIMEOUT, 'config-screen after settings tap');
});

When('I press back', async () => {
  let fromSettingsDetail = false;
  for (const page of ['device-network', 'external-api', 'models']) {
    try {
      await detoxExpect(element(by.id(`config-detail-${page}`))).toBeVisible();
      fromSettingsDetail = true;
      break;
    } catch { /* Another screen is active. */ }
  }
  await device.pressBack();
  const destination = fromSettingsDetail ? 'config-screen' : 'main-menu-screen';
  await waitForElement(by.id(destination), UI_TIMEOUT, `${destination} after back`, 'visible');
});

// ── Settings / Config screen ──────────────────────────────────────────────────

Then(/^I should see the settings(?: "(device-network|external-api|models)" detail)? screen$/, async (page?: string) => {
  const screen = page ? `config-detail-${page}` : 'config-screen';
  await waitForElement(by.id(screen), UI_TIMEOUT, screen, 'visible');
});
