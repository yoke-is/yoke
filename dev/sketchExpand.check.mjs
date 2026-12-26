// Headless check of the sketch's expand control in the mock: inline, over the whole window, and back.
// 1000 px tall: in a shorter window the thread covers the inline sketch's header (a separate bug).
//   python3 scripts/check-ui.py -- node dev/sketchExpand.check.mjs OUT_DIR   (ENGINE=webkit for WebKit)
import * as engines from 'playwright-core';
import assert from 'node:assert/strict';
import { openReplies } from './threadFixture.mjs';

const out = process.argv[2] ?? '.';
const engine = process.env.ENGINE === 'webkit' ? 'webkit' : 'chromium';
const browser = await engines[engine].launch({ headless: true, ...(engine === 'chromium' && process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?media`);
  await openReplies(page, 'Option A');
  const media = page.locator('.message-media', { has: page.locator('img[alt="Option A"]') }).first();
  await media.waitFor();
  await media.locator('img').hover();
  await media.getByRole('button', { name: 'Annotate' }).click();
  const sketch = page.locator('.inline-sketch');
  await sketch.locator('.excalidraw').waitFor({ timeout: 20000 });
  await page.waitForTimeout(1500);
  // Mark the editor's element: the same one must still be there after expanding and collapsing.
  await sketch.locator('.excalidraw').evaluate((el) => { el.dataset.mark = 'first-mount'; });
  await sketch.locator('input[aria-label="Sketch note"]').fill('Make the logo bigger');
  await sketch.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/1-inline.png` });

  await sketch.getByRole('button', { name: 'Expand sketch to the whole window' }).click();
  await page.waitForFunction(() => document.querySelector('.inline-sketch-editor').getBoundingClientRect().height > 750);
  const box = await sketch.boundingBox();
  assert.deepEqual([box.x, box.y, box.width, box.height], [0, 0, 1280, 1000], 'sketch covers the window');
  const editor = await sketch.locator('.inline-sketch-editor').boundingBox();
  assert.ok(editor.height > 750, `editor fills the window, got ${editor.height}px`);
  assert.equal(await page.evaluate(() => { const r = document.querySelector('.inline-sketch').getBoundingClientRect(); return [[r.width / 2, r.height / 2], [2, 2], [r.width - 2, 2], [2, r.height - 2], [r.width - 2, r.height - 2]].every(([x, y]) => document.elementFromPoint(x, y)?.closest('.inline-sketch')); }), true, 'nothing sits over the sketch, centre or corners');
  assert.equal(await sketch.locator('.excalidraw').getAttribute('data-mark'), 'first-mount', 'same editor, not remounted');
  await page.screenshot({ path: `${out}/2-expanded.png` });
  // Laid over the chat, as in a narrow window, the thread still takes the sketch above everything else.
  const layer = () => page.locator('.thread-panel').evaluate((el) => [document.documentElement.classList.contains('thread-over'), getComputedStyle(el).zIndex]);
  assert.deepEqual(await layer(), [false, '60'], 'the thread beside the chat');
  await page.setViewportSize({ width: 900, height: 1000 });
  await page.locator('html.thread-over').waitFor({ state: 'attached' });
  assert.deepEqual(await layer(), [true, '60'], 'the thread laid over the chat');
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.locator('html:not(.thread-over)').waitFor({ state: 'attached' });
  // aria-modal holds for the keyboard too: Tab never lands on a control hidden behind the sketch.
  await sketch.locator('input[aria-label="Sketch note"]').focus();
  for (let i = 0; i < 60; i++) {
    await page.keyboard.press('Tab');
    const inside = await page.evaluate(() => { const a = document.activeElement; return !a || a === document.body || !!a.closest('.inline-sketch'); });
    assert.ok(inside, `Tab ${i + 1} left the expanded sketch`);
  }

  // The canvas's own dialogs open on the page's body, outside the sketch, and keep the keyboard:
  // Escape closes the dialog, not the sketch under it.
  await sketch.locator('[data-testid="main-menu-trigger"]').click();
  await page.locator('[data-testid="image-export-button"]').click();
  const dialog = page.locator('[role="dialog"][aria-modal="true"]:not(.inline-sketch)');
  await dialog.waitFor();
  await page.waitForTimeout(300);
  assert.equal(await dialog.evaluate((el) => el.contains(document.activeElement)), true, "the canvas's dialog keeps the focus");
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await sketch.evaluate((el) => el.classList.contains('expanded')), true, 'the sketch stays expanded under it');

  // Yoke's picture viewer is drawn over
  // the sketch and keeps the keyboard too; its shortcut sheet is drawn behind it and doesn't.
  await page.evaluate(async () => { (await import('/src/components/attachmentViewer.ts')).openViewer({ name: 'shot.png', picture: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', pdf: false }); });
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => !!document.activeElement.closest('.image-scrim')), true, 'the picture viewer keeps the focus');
  await page.keyboard.press('Escape');
  await page.locator('.image-scrim').waitFor({ state: 'detached' });
  assert.equal(await sketch.evaluate((el) => el.classList.contains('expanded')), true, 'the sketch stays expanded under the viewer');
  await page.keyboard.press('Meta+/');
  const sheet = page.locator('.shortcut-sheet');
  await sheet.waitFor();
  await sheet.locator('button').first().evaluate((b) => b.focus());
  assert.equal(await page.evaluate(() => !!document.activeElement.closest('.inline-sketch')), true, 'focus in the sheet behind the sketch comes back');
  await sheet.locator('button').first().evaluate((b) => b.click());
  await sheet.waitFor({ state: 'detached' });

  await sketch.locator('input[aria-label="Sketch note"]').press('Escape');
  await page.waitForTimeout(500);
  assert.equal(await sketch.evaluate((el) => el.classList.contains('expanded')), false, 'Escape collapses it');
  assert.equal(await sketch.locator('input[aria-label="Sketch note"]').inputValue(), 'Make the logo bigger');
  assert.equal(await sketch.locator('.excalidraw').getAttribute('data-mark'), 'first-mount');
  await sketch.getByRole('button', { name: 'Expand sketch to the whole window' }).click();
  await sketch.getByRole('button', { name: 'Collapse sketch back above the message box' }).click();
  await page.waitForTimeout(500);
  assert.ok((await sketch.boundingBox()).width < 1280, 'collapse puts it back inline');
  await sketch.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/3-collapsed.png` });
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
