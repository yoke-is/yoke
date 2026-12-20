// Headless check that an inline sketch opened with a reply quote stays usable in a short window:
// the thread never covers the sketch's header, the canvas gives up height first, and a window too
// short even for the smallest canvas scrolls the composer.
//   python3 scripts/check-ui.py -- node dev/sketchShortWindow.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const open = async (height) => {
    const page = await browser.newPage({ viewport: { width: 1280, height } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?media`);
    const media = page.locator('.message-media', { has: page.locator('img[alt="Option A"]') }).first();
    await media.waitFor();
    await media.scrollIntoViewIfNeeded();
    await media.locator('img').hover();
    await media.getByRole('button', { name: 'Annotate' }).click();
    await page.locator('.inline-sketch .excalidraw').waitFor({ timeout: 20000 });
    await page.waitForTimeout(1000);
    assert.ok(await page.locator('.reply-quote').count(), 'a reply quote is open under the sketch');
    return { page, errors };
  };
  const box = (page, sel) => page.locator(sel).first().evaluate((el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, height: r.height }; });
  // What a click at the centre of the element would land on.
  const reaches = (locator) => locator.evaluate((el) => { const r = el.getBoundingClientRect(); const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return !!hit && (hit === el || el.contains(hit)); });

  for (const height of [860, 1000]) {
    const { page, errors } = await open(height);
    const keep = page.locator('.inline-sketch').getByRole('button', { name: 'Keep draft' });
    assert.ok(await reaches(keep), `Keep draft takes a click at 1280x${height}`);
    const thread = await box(page, '.thread');
    const sketch = await box(page, '.inline-sketch');
    assert.ok(thread.bottom <= sketch.top + 0.5, `the thread (bottom ${thread.bottom}) stays above the sketch (top ${sketch.top}) at ${height}`);
    assert.ok(thread.height >= 90, `the thread keeps a few lines at ${height}, got ${thread.height}px`);
    const send = await box(page, '.vc-box');
    assert.ok(send.bottom <= height, `the message box is in view at ${height}`);
    const editor = await box(page, '.inline-sketch-editor');
    if (height === 1000) assert.equal(Math.round(editor.height), 340, 'a tall enough window keeps the full canvas');
    else assert.ok(editor.height >= 140 && editor.height < 340, `the canvas gives up height at ${height}, got ${editor.height}px`);
    await page.screenshot({ path: `${out}/sketch-${height}.png` });
    await keep.click({ timeout: 3000 });
    await page.locator('.inline-sketch').waitFor({ state: 'detached', timeout: 5000 });
    assert.deepEqual(errors, []);
    await page.close();
  }

  // The app's smallest window: the composer scrolls, and every part of the sketch is still reached.
  const { page, errors } = await open(520);
  const editor = await box(page, '.inline-sketch-editor');
  assert.ok(editor.height >= 140, `the canvas keeps its floor at 520, got ${editor.height}px`);
  const quote = await box(page, '.reply-quote');
  const sketch = await box(page, '.inline-sketch');
  assert.ok(sketch.bottom <= quote.top + 0.5, 'the sketch does not overlap the reply quote');
  await page.locator('.composer-wrap').evaluate((el) => { el.scrollTop = 0; });
  const keep = page.locator('.inline-sketch').getByRole('button', { name: 'Keep draft' });
  assert.ok(await reaches(keep), 'Keep draft takes a click once the composer is scrolled up at 520');
  await page.screenshot({ path: `${out}/sketch-520-top.png` });
  assert.deepEqual(errors, []);
  await page.close();
  console.log('ok');
} finally {
  await browser.close();
}
