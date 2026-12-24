// Headless check, in Chromium and WebKit: a sketch's name opens its drawing in the sketch editor, from
// a sent message and from the Library; without its drawing it opens as a picture. No Mac app opens.
//   python3 scripts/check-ui.py -- node dev/sketchName.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const NOTE = 'Give the title more room';

async function run(engine, type) {
  const browser = await type.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?update=none&silent=1`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(() => {
      const real = window.__TAURI_INTERNALS__.invoke;
      window.left = [];
      window.__TAURI_INTERNALS__.invoke = (cmd, ...rest) => {
        if (cmd === 'reveal_file' || cmd === 'library_open') window.left.push(cmd);
        return real(cmd, ...rest);
      };
    });
    const left = () => page.evaluate(() => window.left);
    const sketch = page.locator('.inline-sketch');
    const note = sketch.getByLabel('Sketch note', { exact: true });
    await page.getByRole('button', { name: 'Draw on a canvas', exact: true }).click();
    await sketch.locator('.excalidraw').waitFor();
    await note.fill(NOTE);
    await sketch.locator('label:has([data-testid="toolbar-freedraw"])').click();
    const box = await sketch.locator('canvas').last().boundingBox();
    await page.mouse.move(box.x + 300, box.y + 130);
    await page.mouse.down();
    await page.mouse.move(box.x + 420, box.y + 200, { steps: 12 });
    await page.mouse.up();
    await sketch.getByRole('button', { name: 'Attach sketch', exact: true }).click();
    await sketch.waitFor({ state: 'detached' });
    await page.locator('.vc-text').first().fill('Like this');
    await page.locator('.vc-text').first().press('Enter');

    // The editor has the stroke and its note: Attach is offered only for a drawing with something in it.
    const opened = async (from) => {
      await sketch.locator('.excalidraw').waitFor();
      assert.equal(await note.inputValue(), NOTE, `${engine}: the note, from ${from}`);
      await page.waitForFunction(() => ![...document.querySelectorAll('.inline-sketch button')].find((b) => /Attach sketch/.test(b.textContent + b.ariaLabel))?.disabled);
      await page.waitForTimeout(500);
      await page.screenshot({ path: `${out}/${engine}-${from}.png` });
      assert.deepEqual(await left(), [], `${engine}: no other app from ${from}`);
      await sketch.getByRole('button', { name: /discard/i }).first().click();
      const sure = page.getByRole('button', { name: /^Discard/ }).last();
      if (await sketch.count()) await sure.click();
      await sketch.waitFor({ state: 'detached' });
    };
    const name = page.locator('.msg.me button.attach-caption', { hasText: NOTE });
    await name.click();
    await opened('message');

    const library = async () => {
      await page.evaluate(async () => (await import('/src/app.ts')).setView('library'));
      return page.locator('main.library .lib-name', { hasText: NOTE });
    };
    await (await library()).click();
    await opened('library');

    // The drawing is gone.
    await page.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.startsWith('yoke-mock-scene-')) localStorage.removeItem(k); });
    await name.click();
    const viewer = page.locator('.image-dialog');
    await viewer.waitFor();
    assert.equal(await viewer.locator('.viewer-name').textContent(), NOTE);
    await page.screenshot({ path: `${out}/${engine}-picture.png` });
    assert.deepEqual(await left(), []);
    await viewer.getByRole('button', { name: 'Show in Finder', exact: true }).click();
    await viewer.waitFor({ state: 'detached' });
    await page.waitForFunction(() => window.left.includes('reveal_file'));
    // The Library's Open still hands it to its Mac app.
    await library();
    await page.locator('main.library').getByRole('button', { name: `Open ${NOTE}`, exact: true }).click();
    await page.waitForFunction(() => window.left.includes('library_open'));
    assert.deepEqual(await left(), ['reveal_file', 'library_open']);
    assert.deepEqual(errors, []);
    console.log(`${engine}: ok`);
  } finally {
    await browser.close();
  }
}

await Promise.all([run('chromium', chromium), run('webkit', webkit)]);
