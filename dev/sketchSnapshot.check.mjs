// Headless check: while sketching, the Library icon adds a picture of the drawing to the Library and
// leaves the sketch open, and Attach puts the sketch there before its message is sent. In Chromium and WebKit.
//   python3 scripts/check-ui.py -- node dev/sketchSnapshot.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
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
    const snapshot = sketch.getByRole('button', { name: 'Add snapshot to library', exact: true });
    assert.equal(await snapshot.getAttribute('title'), 'Add snapshot to library');
    assert.equal(await snapshot.isDisabled(), true, 'nothing to add yet');
    await sketch.getByLabel('Sketch note', { exact: true }).fill('Give the title more room');
    await sketch.locator('label:has([data-testid="toolbar-freedraw"])').click();
    const box = await sketch.locator('canvas').last().boundingBox();
    await page.mouse.move(box.x + 300, box.y + 130);
    await page.mouse.down();
    await page.mouse.move(box.x + 420, box.y + 200, { steps: 12 });
    await page.mouse.up();
    await snapshot.hover();
    await page.screenshot({ path: `${out}/${engine}-sketch.png` });
    await snapshot.click();
    await page.getByText('Kept Give the title more room.png in the Library.').waitFor();
    assert.equal(await sketch.locator('.excalidraw').count(), 1, 'the sketch stays open');
    assert.equal(await page.locator('.attach-strip').count(), 0, 'nothing is attached');
    await page.screenshot({ path: `${out}/${engine}-kept.png` });
    const [item, size] = await page.evaluate(async () => {
      const { call, state } = await import('/src/app.ts');
      const [added] = await call('library_list', { id: state.selected });
      const { mime, data } = await call('library_content', { id: state.selected, item: added.id });
      const picture = new Image();
      picture.src = `data:${mime};base64,${data}`;
      await picture.decode();
      return [added, [picture.naturalWidth, picture.naturalHeight]];
    });
    assert.deepEqual([item.kind, item.title, item.mime], ['file', 'Give the title more room.png', 'image/png']);
    assert.ok(size[0] > 50 && size[1] > 30, `a picture of the stroke, not ${size}`);
    await page.evaluate(async () => (await import('/src/app.ts')).setView('library'));
    await page.locator('main.library').getByText('Give the title more room.png').first().waitFor();
    await page.screenshot({ path: `${out}/${engine}-library.png` });
    await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
    await page.locator('.composer-wrap .vc-text').evaluate((el) => { el.value = 'Look at this'; el.dispatchEvent(new Event('input')); });
    await sketch.getByLabel('Sketch note', { exact: true }).fill('Attached, not sent');
    await sketch.getByRole('button', { name: 'Send to chat', exact: true }).click();
    await page.getByText("Your sketch is with the message you were writing. Press Send when it's ready.").waitFor();
    await sketch.waitFor({ state: 'detached' });
    assert.equal(await page.locator('.composer-wrap .attach-strip').count(), 1, 'it waits beside the message being written');
    await page.screenshot({ path: `${out}/${engine}-attached.png` });
    await page.evaluate(async () => (await import('/src/app.ts')).setView('library'));
    await page.locator('main.library').getByText('Attached, not sent').first().waitFor();
    assert.deepEqual(errors, []);
    console.log(`${engine}: PASS ${size.join('x')} picture kept with the sketch still open; an attached one kept unsent`);
  } finally {
    await browser.close();
  }
}
