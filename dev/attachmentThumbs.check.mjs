// Headless check of attachment thumbnails in the mock: a screenshot and a PDF in the message box,
// the same as thumbnails in the sent message, and the viewer for each (Escape, click outside,
// scrolling a PDF's pages).
//   python3 scripts/check-ui.py -- node dev/attachmentThumbs.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?attach&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const box = page.locator('.vc-box');
  const tiles = box.locator('.attach-tile');
  await tiles.nth(1).waitFor({ timeout: 10000 });
  assert.equal(await tiles.count(), 2, 'a screenshot and a PDF');
  const pdf = box.locator('.attach-tile.pdf');
  assert.equal(await pdf.locator('.attach-kind').textContent(), 'PDF');
  await box.screenshot({ path: `${out}/1-composer-thumbnails.png` });

  // The composer's PDF opens large; Escape closes it and focus goes back to the thumbnail.
  await pdf.locator('.attach-open').click();
  const viewer = page.locator('.image-dialog.pdf');
  await viewer.waitFor();
  await page.waitForFunction(() => document.querySelectorAll('.viewer-pages img').length === 4);
  assert.match(await viewer.locator('.viewer-detail').textContent(), /PDF · 7 pages/);
  await page.screenshot({ path: `${out}/2-pdf-viewer.png` });
  await viewer.locator('.viewer-pages').evaluate((el) => el.scrollTo({ top: el.scrollHeight, behavior: 'instant' }));
  await page.waitForFunction(() => document.querySelectorAll('.viewer-pages img').length === 7, null, { timeout: 5000 });
  await page.waitForTimeout(200);
  await viewer.locator('.viewer-pages').evaluate((el) => el.scrollTo({ top: el.scrollHeight, behavior: 'instant' }));
  // The pages scroll inside the viewer, which stays within the window.
  const scroll = await viewer.locator('.viewer-pages').evaluate((el) => ({ top: el.scrollTop, bottom: el.closest('.image-dialog').getBoundingClientRect().bottom, h: innerHeight }));
  assert.ok(scroll.top > 0 && scroll.bottom <= scroll.h, JSON.stringify(scroll));
  await page.screenshot({ path: `${out}/3-pdf-viewer-scrolled.png` });
  await page.keyboard.press('Escape');
  await viewer.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => document.activeElement?.closest('.attach-tile.pdf') !== null), true, 'focus back on the thumbnail');

  // The screenshot opens large; a click outside closes it.
  await tiles.first().locator('.attach-open').click();
  await page.locator('.image-dialog.viewer').waitFor();
  await page.mouse.click(10, 10);
  await page.locator('.image-scrim').waitFor({ state: 'detached' });

  // Sent: the same files as thumbnails under the words, not a list of paths.
  await box.locator('.vc-text').fill('Here is the review deck and what I see on screen.');
  await box.locator('.vc-text').press('Enter');
  const sent = page.locator('.msg.me').last();
  await sent.locator('.attach-strip.sent .attach-tile').nth(1).waitFor({ timeout: 10000 });
  assert.equal(await sent.locator('.attach-strip.sent .attach-tile.pdf .attach-kind').textContent(), 'PDF');
  assert.doesNotMatch(await sent.locator('.bubble').innerText(), /Attached:/);
  // No path anywhere in the message, its tooltips or labels; each picture's file name under it.
  const shown = await sent.evaluate((el) => [el.innerText, ...[...el.querySelectorAll('*')].flatMap((e) => ['title', 'aria-label', 'alt'].map((a) => e.getAttribute(a) ?? ''))].join('\n'));
  assert.doesNotMatch(shown, /\/(Users|private|var|tmp)\//, shown);
  const names = sent.locator('button.attach-caption');
  assert.equal(await names.count(), 2, 'a file name under each picture');
  await sent.scrollIntoViewIfNeeded();
  await sent.screenshot({ path: `${out}/4-sent-thumbnails.png` });
  await names.first().click();
  await page.waitForFunction(() => (window.__revealed ?? []).length === 1);
  assert.match(await page.evaluate(() => window.__revealed[0]), /^\//, 'the owner reveals the file by its path');
  // A redraw builds the file names anew; the one with keyboard focus keeps it.
  await names.first().focus();
  await names.first().evaluate((el) => { el.dataset.old = '1'; });
  // main.ts answers the window's focus event with refreshProject, which redraws the chat.
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForFunction(() => { const n = document.querySelector('button.attach-caption'); return n && !n.dataset.old; });
  assert.equal(await page.evaluate(() => document.activeElement?.matches('button.attach-caption:not([data-old])') ?? false), true, 'focus stays on the file name through a redraw');
  await sent.locator('.attach-tile.pdf .attach-open').click();
  await page.waitForFunction(() => document.querySelectorAll('.viewer-pages img').length === 4);
  await page.screenshot({ path: `${out}/5-sent-pdf-viewer.png` });
  await page.keyboard.press('Escape');
  await page.locator('.image-scrim').waitFor({ state: 'detached' });

  // A PDF whose pages can't be read here: the first page, and why it's the only one.
  await page.goto(`${process.env.YOKE_MOCK_URL}?attach&pdf=fail&signedin=1&silent=1&update=none`);
  await page.locator('.vc-box .attach-tile.pdf').waitFor({ timeout: 10000 });
  await page.locator('.vc-box .attach-tile.pdf .attach-open').click();
  await page.locator('.viewer-note:not([hidden])').waitFor();
  assert.match(await page.locator('.viewer-note').textContent(), /^Showing the first page only\. .* isn't on this Mac\.$/);
  await page.screenshot({ path: `${out}/6-pdf-first-page-only.png` });
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
