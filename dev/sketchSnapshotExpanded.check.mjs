// Headless check: a snapshot taken while the sketch is expanded over the window shows its toast on top
// of the sketch, not hidden behind it, and over no control of the sketch, with and without kept sketches
// listed under it and one just removed, a long name included; one of those opens there and leaves the
// sketch expanded. In Chromium and WebKit, in a wide window, at the widths where the canvas puts its
// Edit control in the middle of its bottom row, in the smallest window, and in one narrow enough that
// the sketch's footer wraps (1000 px tall: in a shorter one the thread covers the inline sketch's
// header, a separate bug).
//   python3 scripts/check-ui.py --timeout 900 -- node dev/sketchSnapshotExpanded.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
for (const [engine, type] of [['chromium', chromium], ['webkit', webkit]]) for (const [width, height] of [[1280, 900], [900, 800], [760, 800], [760, 520], [640, 1000]]) for (const kept of [0, 12]) for (const gone of ['', 'Gone', 'Long name '.repeat(100)]) {
  const removed = !gone ? '' : gone === 'Gone' ? '-removed' : '-removed-long';
  const browser = await type.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width, height } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(([n, gone]) => {
      const scene = JSON.stringify({ type: 'excalidraw', version: 2, elements: [], appState: {}, files: {} });
      localStorage.setItem('yoke-mock-sketches-01SEEDLOCAL', JSON.stringify(Array.from({ length: n }, (_, i) => ({ id: `k${i}`, name: `Kept ${i}`, kind: 'draft', at: i, thumb: null, scene }))));
      localStorage.setItem('yoke-mock-sketches-removed-01SEEDLOCAL', JSON.stringify(gone ? [{ id: 'g0', name: gone, kind: 'draft', at: 0, scene }] : []));
    }, [kept, gone]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.getByRole('button', { name: 'Draw on a canvas', exact: true }).click();
    const sketch = page.locator('.inline-sketch');
    await sketch.locator('.excalidraw').waitFor();
    await page.waitForFunction(() => document.querySelector('.inline-sketch.expanded'));
    // The way to past sketches takes no row of its own, whatever the status beside it says.
    const oneRow = async (when) => {
      if (width < 760) return;
      const [past, send] = await Promise.all(['View all past sketches', 'Send to chat'].map((name) => sketch.getByRole('button', { name, exact: true }).boundingBox()));
      assert.ok(Math.abs(past.y + past.height / 2 - send.y - send.height / 2) < 4, `${when}: past sketches and Send share a row, got ${JSON.stringify([past, send])}`);
    };
    // The longest status there is before anything is drawn or written.
    await sketch.getByText('Draft · not sent. Undo and Clear are in the canvas tools.', { exact: true }).waitFor();
    await oneRow('untouched');
    await sketch.getByLabel('Sketch note', { exact: true }).fill('Give the title more room');
    const strip = sketch.locator('.sketch-history');
    if (kept) {
      await strip.waitFor();
      const at = await strip.boundingBox();
      assert.ok(at.y + at.height <= height && at.x + at.width <= width, `the kept sketches fit the window, got ${JSON.stringify(at)}`);
    } else assert.equal(await strip.isHidden(), true, 'no strip with nothing kept');
    const undo = sketch.getByRole('button', { name: 'Undo', exact: true }).and(sketch.locator('.sketch-history-undo'));
    if (gone) {
      await undo.waitFor();
      const at = await undo.boundingBox();
      assert.ok(at.y + at.height <= height && at.x + at.width <= width, `the removed sketch's Undo fits the window, got ${JSON.stringify(at)}`);
    } else assert.equal(await undo.count(), 0, 'no Undo with nothing removed');
    await sketch.locator('label:has([data-testid="toolbar-freedraw"])').click();
    const box = await sketch.locator('canvas').last().boundingBox();
    await page.mouse.move(box.x + 300, box.y + box.height * 0.4);
    await page.mouse.down();
    await page.mouse.move(box.x + 460, box.y + box.height * 0.6, { steps: 12 });
    await page.mouse.up();
    await sketch.getByRole('button', { name: 'Add snapshot to library', exact: true }).click();
    await oneRow('after drawing');
    const toast = page.locator('.toast', { hasText: 'Kept Give the title more room.png in the Library.' });
    await toast.waitFor();
    await page.screenshot({ path: `${out}/${engine}-${width}x${height}${kept ? '-kept' : ''}${removed}-${tag}-expanded-toast.png` });
    // The toast lets clicks through, so hit-testing skips it; let it take hits just for this probe,
    // then ask what is painted at its centre.
    await page.addStyleTag({ content: '.toast { pointer-events: auto !important; }' });
    const onTop = await toast.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('.toast') === el;
    });
    assert.equal(onTop, true, 'the toast is painted over the expanded sketch');
    assert.equal(await sketch.evaluate((el) => el.classList.contains('expanded')), true, 'the sketch stays expanded');
    // It covers only drawing space: no visible control of the sketch (the canvas's tools, zoom, menu,
    // undo and help, the note, Attach) lies under it.
    const covered = await toast.evaluate((el) => {
      const t = el.getBoundingClientRect();
      return [...document.querySelectorAll('.inline-sketch :is(button, input, select, label, [role="button"])')]
        .map((c) => [c, c.getBoundingClientRect()])
        .filter(([, r]) => r.width > 0 && r.height > 0 && r.left < t.right && r.right > t.left && r.top < t.bottom && r.bottom > t.top)
        .map(([c]) => c.getAttribute('aria-label') || c.getAttribute('title') || c.textContent.trim() || c.outerHTML.slice(0, 80));
    });
    assert.deepEqual(covered, [], 'controls under the toast');
    if (kept) {
      await sketch.getByRole('button', { name: 'Open draft sketch Kept 3', exact: true }).click();
      await page.waitForFunction(() => document.querySelector('input[aria-label="Sketch note"]')?.value === 'Kept 3');
      await sketch.locator('.excalidraw').waitFor();
      assert.equal(await sketch.evaluate((el) => el.classList.contains('expanded')), true, 'opening a kept sketch leaves it expanded');
      // The strip was drawn again, and the button pressed went with it.
      await page.waitForTimeout(500);
      assert.equal(await page.evaluate(() => !!document.activeElement.closest('.inline-sketch')), true, 'the keyboard stays in the sketch');
      await page.keyboard.press('Escape');
      assert.equal(await sketch.evaluate((el) => el.classList.contains('expanded')), false, 'Escape then collapses it');
      assert.equal(await sketch.getByRole('button', { name: 'View all past sketches', exact: true }).count(), 0, 'collapsed, past sketches is not in the footer');
    }
    assert.deepEqual(errors, []);
    console.log(`${engine} ${width}x${height}, ${kept} kept, ${removed.slice(1) || 'none removed'}: PASS toast over the expanded sketch, over no control`);
  } finally {
    await browser.close();
  }
}
