// Dragging a Library item by its head puts its reference in the message box beside the Library, instead
// of drawing the capture box. ⌥-drag, and a drag on the page's empty space, still draw the box. In
// Chromium and in WebKit.
//   python3 scripts/check-ui.py --base origin/main -- node dev/libraryDrag.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
mkdirSync(out, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';

async function check(name, engine) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&relay=up&people&dms&library=demo`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('nav.side').getByRole('button', { name: /^Library/ }).click();
    const item = page.locator('main.library .lib-item').first();
    await item.waitFor();
    // A direct message is the message box that can be open beside the Library.
    await page.evaluate(async () => { const { openDm } = await import('/src/dm.ts'); openDm('01SEEDLOCAL', 'm0'); });
    const box = page.locator('aside.dm-panel .dm-box');
    await box.waitFor();
    const id = await item.getAttribute('data-item');
    const boxes = page.locator('.yk-box');
    const middle = async (l) => { const b = await l.boundingBox(); return [b.x + b.width / 2, b.y + b.height / 2]; };

    const drag = async (from, to, during) => {
      await page.mouse.move(...from);
      await page.mouse.down();
      await page.mouse.move(from[0] + 12, from[1] + 4, { steps: 4 });
      await page.mouse.move(...to, { steps: 8 });
      await during();
      await page.mouse.up();
    };
    const cursors = await item.evaluate((li) => ['.lib-item-head', '.lib-item-head > svg', 'button.lib-name', '.lib-item-head button.lib-icon'].map((s) => getComputedStyle(li.querySelector(s)).cursor));
    assert.deepEqual(cursors, ['grab', 'grab', 'pointer', 'default'], `${name}: a grab hand where the item drags, its buttons' cursors as they were`);

    // Esc ends each box before its release, so nothing is captured.
    const draws = async (from, what) => drag(from, [from[0] + 60, from[1] + 60], async () => {
      assert.equal(await boxes.count(), 1, `${name}: ${what} draws the capture box`);
      await page.keyboard.press('Escape');
    });
    const main = await page.locator('main.library').boundingBox();
    await draws([main.x + main.width / 2, main.y + main.height - 80], 'a drag on empty space');
    await page.keyboard.down('Alt');
    await draws(await middle(item.locator('.lib-item-head > svg').first()), '⌥-drag on an item');
    await page.keyboard.up('Alt');

    // After the boxes: WebKit sends no pointerdown for the first press after an item is dropped.
    for (const part of ['svg', '.lib-name']) {
      await box.fill('');
      await drag(await middle(item.locator(`.lib-item-head > ${part}`).first()), await middle(box), async () => {
        await page.screenshot({ path: `${out}/library-drag-${name}-${tag}.png` });
        assert.equal(await boxes.count(), 0, `${name}: no capture box while the item is dragged by its ${part}`);
      });
      const got = await box.inputValue();
      assert.ok(got.includes(id), `${name}: dragged by its ${part}, the message box holds ${JSON.stringify(got)}, not item ${id}`);
    }
    assert.deepEqual(errors, []);
    console.log(`ok: ${name}`);
  } finally {
    await browser.close();
  }
}

const failed = [];
for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) await check(name, engine).catch((e) => failed.push(e));
for (const e of failed) console.error(e.message);
process.exitCode = failed.length ? 1 : 0;
