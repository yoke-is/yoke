// Headless check of Add agents' Account picker when this Mac's own Claude login is signed in to a
// saved account: one choice, under that account's name, as Settings shows one card.
//   python3 scripts/check-ui.py -- node dev/macLoginPicker.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?accounts&maclogin`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('.panel-add-agent').click();
  const dialog = page.getByRole('dialog', { name: 'Connect your Claude Code or Codex subscription' });
  await dialog.locator('.where-here').click();
  await dialog.locator('.type-tile', { hasText: 'Claude' }).first().click();
  const select = dialog.getByLabel('Account', { exact: true });
  await select.waitFor();
  // The saved accounts load after the dialog opens.
  await page.waitForFunction(() => document.querySelectorAll('select[name="account"] option').length > 1);
  const options = await select.locator('option').allTextContents();
  await select.evaluate((el) => { el.size = el.options.length; });
  await dialog.locator('form.hire').screenshot({ path: `${out}/picker-mac-login${tag}.png` });
  console.log(JSON.stringify(options));
  if (!tag || tag === '-after') {
    assert.deepEqual(options.map((o) => o.replace(/ · .*/, '')), ['Personal (me@example.com)', 'work@example.com'], "one choice for this Mac's login, under the saved account's name");
  }
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
