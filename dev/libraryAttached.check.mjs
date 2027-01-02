// Headless check: a sketch kept as a draft is labelled Draft, and one a message carries Attached, from
// the moment it is in the message box until it is taken out or its message is deleted. The Library's
// filter finds both. In Chromium and WebKit.
//   python3 scripts/check-ui.py -- node dev/libraryAttached.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
async function check(engine, type) {
  const browser = await type.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?update=none&library=draft`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const show = (view) => page.evaluate(async (v) => (await import('/src/app.ts')).setView(v), view);
    const library = page.locator('main.library');
    const item = (title) => library.locator('.lib-item', { hasText: title });
    const labels = async (title, expected) => {
      await show('library');
      await item(title).first().waitFor();
      await page.waitForFunction(([t, want]) => {
        const row = [...document.querySelectorAll('main.library .lib-item')].find((r) => r.textContent.includes(t));
        return row && JSON.stringify([...row.querySelectorAll('.lib-label')].map((l) => l.textContent)) === want;
      }, [title, JSON.stringify(expected)], { timeout: 5000 }).catch(async () => assert.deepEqual(await item(title).locator('.lib-label').allTextContents(), expected, title));
    };
    // Beside a message being written, a sketch waits in the box for its Send.
    const attach = async (note) => {
      await show('chat');
      await page.locator('.composer-wrap .vc-text').fill(`About ${note}`);
      await page.getByRole('button', { name: 'Draw on a canvas', exact: true }).click();
      const sketch = page.locator('.inline-sketch');
      await sketch.locator('.excalidraw').waitFor();
      await sketch.getByLabel('Sketch note', { exact: true }).fill(note);
      await sketch.locator('label:has([data-testid="toolbar-freedraw"])').click();
      const box = await sketch.locator('canvas').last().boundingBox();
      await page.mouse.move(box.x + 300, box.y + 130);
      await page.mouse.down();
      await page.mouse.move(box.x + 420, box.y + 200, { steps: 8 });
      await page.mouse.up();
      await sketch.getByRole('button', { name: 'Send to chat', exact: true }).click();
      await sketch.waitFor({ state: 'detached' });
    };

    await labels('Empty state idea', ['Sketch', 'Image', 'Draft']);
    await attach('Move the title');
    await labels('Move the title', ['Sketch', 'Image', 'Attached']);

    // Taken out of the message box before it was sent.
    await show('chat');
    await page.getByRole('button', { name: 'Remove Move the title', exact: true }).click();
    await labels('Move the title', ['Sketch', 'Image']);

    // Sent, it stays attached.
    await attach('Bigger button');
    await page.locator('.vc-send').click();
    await page.locator('.vc-box .attach-strip').waitFor({ state: 'detached' });
    await labels('Bigger button', ['Sketch', 'Image', 'Attached']);
    await page.screenshot({ path: `${out}/${engine}-1-labels.png` });

    // The filter finds each.
    const pick = async (label, titles) => {
      await library.locator('.lib-label-pick', { hasText: label }).click();
      assert.deepEqual(await library.locator('.lib-name').allTextContents(), titles, label);
      await page.screenshot({ path: `${out}/${engine}-2-${label.toLowerCase()}.png` });
      await library.locator('.lib-label-pick', { hasText: label }).click();
    };
    await page.getByRole('button', { name: 'Labels', exact: true }).click();
    await pick('Draft', ['Empty state idea']);
    await pick('Attached', ['Bigger button']);

    // Its message deleted, nothing carries it.
    await page.evaluate(async () => {
      const { call, state } = await import('/src/app.ts');
      const sent = JSON.parse(localStorage.getItem(`yoke-mock-thread-${state.selected}`) ?? '[]').filter((e) => e.type === 'sent' && e.text.includes('Bigger button'));
      await call('chat_cancel', { id: state.selected, message: sent.at(-1).id, delete: true });
    });
    await show('chat');
    await labels('Bigger button', ['Sketch', 'Image']);
    assert.deepEqual(errors, []);
    console.log(`${engine}: PASS Draft and Attached labels follow the box, the send and the delete`);
  } finally {
    await browser.close();
  }
}
const ran = await Promise.allSettled([check('chromium', chromium), check('webkit', webkit)]);
const failed = ran.filter((r) => r.status === 'rejected');
failed.forEach((r) => console.error(r.reason));
process.exit(failed.length ? 1 : 0);
