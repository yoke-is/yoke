// Headless check: Record a short, from the command palette, steps aside while it records, comes
// back with the clip, and offers Show in Finder and each site's upload page. Nothing posts.
//   python3 scripts/check-ui.py -- node dev/shortClip.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });

  await page.keyboard.press('Meta+k');
  await page.getByRole('combobox', { name: 'Search commands' }).fill('record a short');
  await page.getByRole('option', { name: /Record a short/ }).waitFor();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Record a short' });
  await dialog.waitFor();
  await dialog.locator('select.short-clip-length').selectOption('30');
  await dialog.screenshot({ path: `${out}/short-clip-1-open.png` });

  // The mock answers at once; the dialog must be back with the clip and its share buttons.
  await dialog.locator('button.short-clip-record').click();
  await dialog.getByRole('status').waitFor();
  const status = await dialog.getByRole('status').textContent();
  assert.match(status, /^Your short is ready: Yoke-short-\d+\.mp4\. .*Yoke doesn't sign in to them or post for you\.$/);
  assert.equal(await dialog.locator('select.short-clip-length').inputValue(), '30', 'the length picked stays picked');
  const share = dialog.locator('.short-clip-share button');
  assert.deepEqual(await share.allTextContents(), ['Show in Finder', 'Open YouTube upload', 'Open TikTok upload']);
  await dialog.screenshot({ path: `${out}/short-clip-2-ready.png` });

  await dialog.getByRole('button', { name: 'Open YouTube upload' }).click();
  await dialog.getByRole('button', { name: 'Open TikTok upload' }).click();
  const opened = await page.evaluate(() => window.__opened ?? []);
  assert.deepEqual(opened, ['https://www.youtube.com/upload', 'https://www.tiktok.com/upload']);

  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
  console.log('ok: Record a short opens, records, and offers Finder and the two upload pages', { out });
} finally {
  await browser.close();
}
