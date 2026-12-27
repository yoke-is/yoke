// Headless check that a first run ends with one project: one added with ⌘N while setup is up is the one
// setup opens, and the menu's Rename changes its name.
//   python3 scripts/check-ui.py -- node dev/setupOneProject.check.mjs [OUT_DIR]
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = process.argv[2] ?? mkdtempSync(join(tmpdir(), 'setup-one-project-'));
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?mode=fresh&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.getByRole('button', { name: 'Set up this Mac' }).click();
  await page.getByRole('button', { name: /Install what's missing/ }).click();
  const setup = page.locator('.setup');
  const finish = setup.locator('.actions .btn');
  await setup.getByRole('button', { name: 'Sign in…' }).click({ timeout: 30_000 });
  const pick = 'Choose a folder and open its lead agent…';
  await page.waitForFunction((t) => document.querySelector('.setup .actions .btn')?.textContent === t, pick, { timeout: 30_000 });
  await page.screenshot({ path: `${out}/1-no-project-yet.png` });

  await page.keyboard.press('Meta+n');
  await page.locator('input[name=name]').fill('Launch');
  await page.getByRole('button', { name: 'Add project', exact: true }).last().click();
  await setup.waitFor();
  await page.screenshot({ path: `${out}/2-project-added.png` });
  assert.equal(await finish.innerText(), 'Open Launch', 'setup opens the project there is');
  assert.equal(await setup.locator('select').count(), 0, 'nothing left to choose for it');
  await finish.click();

  const trigger = page.locator('nav.side button.project-switch');
  const menu = page.locator('nav.side .project-menu');
  await trigger.click();
  await menu.waitFor();
  assert.deepEqual(await menu.locator('button.proj .name-text').allInnerTexts(), ['Launch'], 'one project');
  const rename = menu.getByRole('button', { name: 'Rename Launch…' });
  await page.screenshot({ path: `${out}/3-menu.png`, clip: { x: 0, y: 0, width: 420, height: 420 } });
  // In sight however long the list is.
  await menu.evaluate((el) => { el.style.maxHeight = '100px'; el.scrollTop = 0; });
  const [box, foot] = [await menu.boundingBox(), await rename.boundingBox()];
  assert(foot.y >= box.y && foot.y + foot.height <= box.y + box.height, 'Rename stays at the foot while the list scrolls');
  await menu.evaluate((el) => { el.style.maxHeight = ''; });
  await rename.click();
  const field = menu.getByLabel('Project name');
  await field.waitFor();
  assert(await field.evaluate((el) => el === document.activeElement), 'ready to type');
  await page.screenshot({ path: `${out}/4-renaming.png`, clip: { x: 0, y: 0, width: 420, height: 420 } });
  await field.fill('Bakery');
  await field.press('Enter');
  await page.waitForFunction(() => document.querySelector('nav.side .project-switch .name-text')?.textContent === 'Bakery');
  assert.deepEqual(errors, []);
  console.log(`ok, pictures in ${out}`);
} finally {
  await browser.close();
}
