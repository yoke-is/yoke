// Headless check: a snapshot taken while the sketch is expanded over the window shows its toast on top
// of the sketch, not hidden behind it. In Chromium and WebKit.
//   python3 scripts/check-ui.py -- node dev/sketchSnapshotExpanded.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
for (const [engine, type] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await type.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.getByRole('button', { name: 'Draw on a canvas', exact: true }).click();
    const sketch = page.locator('.inline-sketch');
    await sketch.locator('.excalidraw').waitFor();
    await sketch.getByLabel('Sketch note', { exact: true }).fill('Give the title more room');
    await sketch.getByRole('button', { name: 'Expand sketch to the whole window', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('.inline-sketch.expanded'));
    await sketch.locator('label:has([data-testid="toolbar-freedraw"])').click();
    const box = await sketch.locator('canvas').last().boundingBox();
    await page.mouse.move(box.x + 300, box.y + 200);
    await page.mouse.down();
    await page.mouse.move(box.x + 460, box.y + 300, { steps: 12 });
    await page.mouse.up();
    await sketch.getByRole('button', { name: 'Add snapshot to library', exact: true }).click();
    const toast = page.locator('.toast', { hasText: 'Kept Give the title more room.png in the Library.' });
    await toast.waitFor();
    await page.screenshot({ path: `${out}/${engine}-${tag}-expanded-toast.png` });
    // The toast lets clicks through, so hit-testing skips it; let it take hits just for this probe,
    // then ask what is painted at its centre.
    await page.addStyleTag({ content: '.toast { pointer-events: auto !important; }' });
    const onTop = await toast.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('.toast') === el;
    });
    assert.equal(onTop, true, 'the toast is painted over the expanded sketch');
    assert.equal(await sketch.evaluate((el) => el.classList.contains('expanded')), true, 'the sketch stays expanded');
    // It covers only drawing space: below the canvas's tool row, above the note and footer.
    const t = await toast.boundingBox();
    const tools = await sketch.locator('[data-testid="toolbar-freedraw"]').boundingBox();
    const note = await sketch.locator('label:has([aria-label="Sketch note"])').boundingBox();
    assert.ok(t.y > tools.y + tools.height, `toast top ${t.y} clears the tool row ending at ${tools.y + tools.height}`);
    assert.ok(t.y + t.height < note.y, `toast bottom ${t.y + t.height} clears the note starting at ${note.y}`);
    assert.deepEqual(errors, []);
    console.log(`${engine}: PASS toast over the expanded sketch`);
  } finally {
    await browser.close();
  }
}
