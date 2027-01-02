// Headless check: Record a short, from the command palette, steps aside while it records, comes
// back with the clip, and offers Show in Finder and each site's upload page. Nothing posts.
//   python3 scripts/check-ui.py -- node dev/shortClip.check.mjs OUT_DIR [webkit]
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
const engine = process.argv[3] ?? 'chromium';
const browser = await { chromium, webkit }[engine].launch({ headless: true, ...(engine === 'chromium' && process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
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
  await dialog.locator('select.short-clip-length').focus();
  // A redraw leaves the select on the page: a new one would lose focus, and shut its list if that was open.
  assert.ok(await page.evaluate(async () => {
    const select = document.activeElement;
    (await import('/src/app.ts')).render();
    return select.isConnected && select === document.activeElement;
  }), 'the length select stays through a redraw');
  await dialog.locator('select.short-clip-length').selectOption('30');
  await dialog.screenshot({ path: `${out}/short-clip-1-open.png` });

  assert.match(await dialog.locator('p.help').textContent(), /steps aside for the 30 seconds it records/);
  assert.equal(await page.evaluate(() => document.activeElement?.className), 'short-clip-length', 'the length select keeps focus');
  // While it records the dialog is off screen; it comes back with the clip and its share buttons.
  await page.evaluate(() => { window.__clipHold = new Promise((done) => (window.__clipDone = done)); });
  await dialog.locator('button.short-clip-record').click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await page.getByRole('dialog').count(), 0, 'nothing of the dialog is on screen while it records');
  await page.screenshot({ path: `${out}/short-clip-2-recording.png` });
  await page.evaluate(() => window.__clipDone());
  await dialog.waitFor();
  await dialog.getByRole('status').waitFor();
  const status = await dialog.getByRole('status').textContent();
  assert.match(status, /^Your short is ready: Yoke-short-\d+\.mp4\. .*Yoke doesn't sign in to them or post for you\.$/);
  assert.equal(await dialog.locator('select.short-clip-length').inputValue(), '30', 'the length picked stays picked');
  const share = dialog.locator('.short-clip-share button');
  assert.deepEqual(await share.allTextContents(), ['Show in Finder', 'Open YouTube upload', 'Open TikTok upload']);
  await dialog.screenshot({ path: `${out}/short-clip-3-ready.png` });

  await dialog.getByRole('button', { name: 'Open YouTube upload' }).click();
  await dialog.getByRole('button', { name: 'Open TikTok upload' }).click();
  const opened = await page.evaluate(() => window.__opened ?? []);
  assert.deepEqual(opened, ['https://www.youtube.com/upload', 'https://www.tiktok.com/upload']);

  // A hidden window runs no animation frames: the recording still starts and the dialog comes back.
  await page.evaluate(() => { window.__clipHold = undefined; window.requestAnimationFrame = () => 0; });
  await dialog.getByRole('button', { name: 'Record another' }).click();
  await dialog.getByRole('status').filter({ hasText: /Yoke-short-2\.mp4/ }).waitFor({ timeout: 5000 });

  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
  console.log('ok: Record a short opens, records, and offers Finder and the two upload pages', { out });
} finally {
  await browser.close();
}
