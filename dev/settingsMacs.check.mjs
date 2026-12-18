// Headless check of Settings' Macs section in the mock: the other Macs, a line under one it can't
// reach, and Add a Mac. No Swarms page is left to open.
//   python3 scripts/check-ui.py -- node dev/settingsMacs.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { openSettings } from './settings.mjs';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?unreachable=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  // ⌘⇧S no longer opens a Swarms page.
  await page.keyboard.press('Meta+Shift+KeyS');
  assert.equal(await page.locator('.swarms, .swarms-breadcrumb').count(), 0);
  await openSettings(page);
  const macs = page.locator('section.macs-section');
  await macs.locator('.macs li').first().waitFor();
  await macs.scrollIntoViewIfNeeded();
  const lines = await macs.locator('.macs li').allTextContents();
  console.log('Macs:', JSON.stringify(lines));
  assert.ok(lines.some((l) => l.includes("Can't reach")), 'an unreachable Mac says so');
  await page.screenshot({ path: `${out}/macs-1-list.png` });
  await macs.getByRole('button', { name: 'Add a Mac' }).click();
  await macs.locator('#mac-setup').waitFor();
  await page.screenshot({ path: `${out}/macs-2-add.png` });
  assert.deepEqual(errors, []);
  console.log('settings macs: OK');
} finally {
  await browser.close();
}
