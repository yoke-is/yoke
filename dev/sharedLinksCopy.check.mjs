// Headless check of what Forget project and Delete account say about shared links, in the mock.
//   python3 scripts/check-ui.py -- node dev/sharedLinksCopy.check.mjs OUT_DIR
// SHOT_TAG names the screenshots (after, or before with check-ui.py --base origin/main); a before
// run only takes pictures.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { openProjectBrowser } from './projectMenu.mjs';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const side = page.locator('nav.side');

  const projects = await openProjectBrowser(page);
  await projects.locator('.projects li > .trash:not(.edit)').first().click();
  const ask = page.locator('dialog.confirm-dialog');
  await ask.waitFor();
  await page.screenshot({ path: `${out}/forget-project-${tag}.png` });
  if (tag !== 'before') assert.match(await ask.textContent(), /Links you shared from it stop working\./);
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await ask.waitFor({ state: 'detached' });
  await projects.getByRole('button', { name: 'Close' }).click();

  await side.locator('.account-row').click();
  const menu = page.locator('.account-menu');
  await menu.locator('.menu-head').click();
  await menu.getByRole('menuitem', { name: 'Delete account' }).click();
  const dialog = page.locator('[role=dialog]', { hasText: 'permanently deletes' });
  await dialog.waitFor();
  await page.mouse.move(1200, 780);
  await page.screenshot({ path: `${out}/delete-account-${tag}.png` });
  if (tag !== 'before') assert.match(await dialog.textContent(), /turns off links you shared to messages and tasks/);

  assert.deepEqual(errors, []);
  console.log(`shared links copy (${tag}): OK`);
} finally {
  await browser.close();
}
