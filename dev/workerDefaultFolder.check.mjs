// Headless check of worker setup with no project folder chosen: Check this Mac makes ~/Projects
// on the pretend Mac, fills in its path and says so.
//   python3 scripts/check-ui.py -- node dev/workerDefaultFolder.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { openSettings } from './settings.mjs';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?worker-one-mac&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await openSettings(page);
  const macs = page.locator('section.macs-section');
  await macs.getByRole('button', { name: 'Add a Mac' }).click();
  const setup = page.locator('section.worker-setup');
  await setup.locator('.worker-mac input:checked').waitFor();
  const folder = setup.getByPlaceholder('~/Projects');
  assert.equal(await folder.inputValue(), '');
  await setup.scrollIntoViewIfNeeded();
  await setup.screenshot({ path: `${out}/worker-folder-1-empty.png` });
  await page.getByRole('button', { name: 'Check this Mac' }).click();
  await setup.locator('.worker-made-folder', { hasText: 'Yoke made /Users/drodio/Projects on' }).waitFor();
  assert.equal(await folder.inputValue(), '/Users/drodio/Projects');
  await setup.locator('.worker-result li').first().waitFor();
  console.log('note:', await setup.locator('.worker-made-folder').textContent());
  await setup.screenshot({ path: `${out}/worker-folder-2-made.png` });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
