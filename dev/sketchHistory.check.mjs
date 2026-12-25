// Headless check of the sketch history strip in the mock: an attached sketch and a kept draft
// show as named thumbnails under the sketch panel, clicking one opens it to edit, and one removed
// comes back with Undo, also after a reload. One drawing attached twice under one name opens from its
// first picture with the first note.
//   python3 scripts/check-ui.py -- node dev/sketchHistory.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(process.env.YOKE_MOCK_URL);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.startsWith('yoke-mock-sketch')) localStorage.removeItem(k); });
  const sketch = page.locator('.inline-sketch');
  const open = async () => {
    await page.getByRole('button', { name: 'Draw on a canvas' }).first().click();
    await sketch.locator('.excalidraw').waitFor({ timeout: 20000 });
    await page.waitForTimeout(1200);
  };
  const drawBox = async (dx, tool = 'r') => {
    const canvas = await sketch.locator('.inline-sketch-editor').boundingBox();
    await sketch.locator('.inline-sketch-editor').click({ position: { x: 300, y: 200 } });
    await page.keyboard.press(tool);
    await page.mouse.move(canvas.x + 120 + dx, canvas.y + 90);
    await page.mouse.down();
    await page.mouse.move(canvas.x + 260 + dx, canvas.y + 200, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(400);
  };
  const names = () => sketch.locator('.sketch-history-item').evaluateAll((items) => items.map((b) => b.getAttribute('aria-label')));

  await open();
  assert.equal(await sketch.locator('.sketch-history').isHidden(), true, 'no strip before anything is kept');
  await drawBox(0);
  await sketch.locator('input[aria-label="Sketch note"]').fill('Bigger logo');
  await sketch.getByRole('button', { name: 'Attach sketch' }).click();
  await sketch.waitFor({ state: 'detached', timeout: 10000 });

  await open();
  await sketch.locator('.sketch-history-item').first().waitFor();
  assert.deepEqual(await names(), ['Open attached sketch Bigger logo']);
  await drawBox(200, 'o');
  await sketch.locator('input[aria-label="Sketch note"]').fill('Make it red');
  await sketch.locator('input[aria-label="Sketch name"]').fill('Red button');
  await sketch.getByRole('button', { name: 'Save as draft' }).click();
  await page.waitForTimeout(800);

  await open();
  await page.waitForFunction(() => document.querySelectorAll('.sketch-history-item').length === 2);
  assert.deepEqual(await names(), ['Open draft sketch Red button', 'Open attached sketch Bigger logo']);
  assert.equal(await sketch.locator('.sketch-history-item').first().getAttribute('aria-current'), 'true');
  assert.equal(await sketch.locator('.sketch-history-item img').count(), 2, 'each has a thumbnail');
  await sketch.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/1-history-strip.png` });
  await sketch.screenshot({ path: `${out}/1-history-strip-panel.png` });

  await sketch.getByRole('button', { name: 'Open attached sketch Bigger logo' }).click();
  await page.waitForFunction(() => document.querySelector('input[aria-label="Sketch note"]')?.value === 'Bigger logo');
  await page.waitForTimeout(1200);
  await page.waitForFunction(() => document.querySelector('.inline-sketch [role="status"]')?.textContent === 'Draft kept on this Mac · not attached.');
  assert.deepEqual(await names(), ['Open draft sketch Red button', 'Open attached sketch Bigger logo'], 'the draft open before is kept, not doubled');
  assert.equal(await sketch.getByRole('button', { name: 'Attach sketch' }).isEnabled(), true, 'the reopened drawing has strokes');
  await sketch.screenshot({ path: `${out}/2-reopened.png` });

  // Remove one: it leaves the row, Undo is offered, and still is after a reload.
  const removed = sketch.locator('.sketch-history-removed');
  const bin = sketch.getByRole('button', { name: 'Remove sketch Red button' });
  const over = await bin.evaluate((b) => { const r = b.getBoundingClientRect(); return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('button') === b; });
  assert.equal(over, true, 'the bin is what a click on it reaches');
  await bin.click();
  await removed.getByRole('button', { name: 'Undo' }).waitFor();
  assert.deepEqual(await names(), ['Open attached sketch Bigger logo']);
  assert.equal(await removed.textContent(), 'Removed Red button. You can undo this for a day. Undo');
  await sketch.scrollIntoViewIfNeeded();
  await sketch.screenshot({ path: `${out}/3-removed.png` });
  await page.reload();
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await open();
  await removed.getByRole('button', { name: 'Undo' }).click();
  await removed.waitFor({ state: 'hidden' });
  assert.deepEqual(await names(), ['Open draft sketch Red button', 'Open attached sketch Bigger logo'], 'back where it was');

  // Attach it again with only its note changed: Edit sketch on the first picture still has the first note.
  await sketch.getByRole('button', { name: 'Open attached sketch Bigger logo' }).click();
  await page.waitForFunction(() => document.querySelector('input[aria-label="Sketch note"]')?.value === 'Bigger logo');
  for (const note of ['Version A', 'Version B']) {
    await page.waitForTimeout(1200);
    await sketch.locator('input[aria-label="Sketch name"]').fill('Header');
    await sketch.locator('input[aria-label="Sketch note"]').fill(note);
    await sketch.getByRole('button', { name: 'Attach sketch' }).click();
    await sketch.waitFor({ state: 'detached', timeout: 10000 });
    if (note === 'Version B') break;
    await open();
    await sketch.getByRole('button', { name: 'Open attached sketch Header' }).click();
    await page.waitForFunction(() => document.querySelector('input[aria-label="Sketch note"]')?.value === 'Version A');
  }
  const pictures = page.locator('.attach-strip img');
  assert.equal(await pictures.count(), 2, 'both versions wait in the composer');
  await pictures.first().click();
  await page.getByRole('button', { name: 'Edit sketch' }).click();
  await sketch.locator('.excalidraw').waitFor({ timeout: 20000 });
  await page.waitForFunction(() => document.querySelector('input[aria-label="Sketch note"]')?.value);
  const said = await Promise.all(['name', 'note'].map((f) => sketch.locator(`input[aria-label="Sketch ${f}"]`).inputValue()));
  assert.deepEqual(said, ['Header', 'Version A']);
  await page.waitForTimeout(1200);
  await sketch.screenshot({ path: `${out}/4-first-version.png` });
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
