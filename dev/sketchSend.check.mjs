// python3 scripts/check-ui.py --timeout 300 -- node dev/sketchSend.check.mjs [OUT_DIR]
// Sketch from the list of threads and from a channel, in Chromium and WebKit, wide and narrow: the same
// canvas with a border of the app around it and the past sketches under it; Send to chat sends it, and
// Send as a DM sends it to several people at once, or to one, whose conversation then shows the picture, or
// to a group, once to each person in it.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });

async function run(engine, width, height) {
  const name = `${engine.name()}-${width}`;
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width, height } });
    page.setDefaultTimeout(20000);
    const errors = [];
    page.on('pageerror', (e) => { if (!/access control/.test(e.message)) errors.push(e.message); });
    const shot = (what) => (out ? page.screenshot({ path: `${out}/${name}-${what}.png` }) : null);
    await page.goto(`${process.env.YOKE_MOCK_URL}?demochannels&calm&silent&update=none&relay=up&members=7&demogroup`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const sketch = page.locator('.inline-sketch');
    const press = (label) => sketch.getByRole('button', { name: label, exact: true }).click();
    const drawOne = async (note) => {
      await sketch.locator('.excalidraw').waitFor();
      await sketch.locator('label:has([data-testid="toolbar-freedraw"])').click();
      const box = await sketch.locator('canvas').last().boundingBox();
      const [x, y] = [box.x + box.width * 0.4, box.y + box.height * 0.45];
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 90, y + 40, { steps: 10 });
      await page.mouse.up();
      await sketch.getByLabel('Sketch note', { exact: true }).fill(note);
    };
    /** The border: the app shows through it, and a click on it lands on the sketch. */
    const bordered = async () => {
      const [edge, hit] = await sketch.evaluate((el) => [getComputedStyle(el).borderTopWidth, document.elementFromPoint(3, 3) === el]);
      assert.equal(edge, width >= 750 ? '30px' : `${width * 0.04}px`);
      assert.ok(hit, 'a click on the border reaches nothing behind the sketch');
    };
    const discussSketch = page.locator('.discuss-views').getByRole('button', { name: /^Sketch/ });

    // From the list of threads, where there is no message box.
    await page.evaluate(async () => { const { state, render } = await import('/src/app.ts'); (await import('/src/threadOpen.ts')).listThreads(state.selected); render(); });
    await page.locator('.threads-list').waitFor();
    assert.equal(await page.locator('.composer-wrap').count(), 0);
    await discussSketch.click();
    await drawOne('Bigger logo');
    assert.equal(await page.locator('.whats-new-scrim').count(), 0, 'no smaller canvas');
    await bordered();
    const send = sketch.getByRole('button', { name: 'Send to chat', exact: true });
    const colour = await send.evaluate((el) => [getComputedStyle(el).backgroundColor, (() => { const d = document.body.appendChild(document.createElement('i')); d.style.color = 'var(--amber)'; const c = getComputedStyle(d).color; d.remove(); return c; })()]);
    assert.equal(colour[0], colour[1], 'Send to chat is amber');
    await shot('1-from-threads');
    await press('Send to chat');
    await sketch.waitFor({ state: 'detached' });
    const mine = page.locator('.msg.me').filter({ hasText: 'Bigger logo' });
    await mine.locator('img').first().waitFor();
    assert.equal(await page.locator('.composer-wrap .attach-strip').count(), 0, 'nothing is left in the message box');
    await page.waitForTimeout(500);
    await shot('2-sent-to-chat');

    // From a channel: the same canvas, with the sketch just sent in its history.
    await page.getByRole('button', { name: 'Draw on a canvas', exact: true }).click();
    await drawOne('Red button');
    await bordered();
    await sketch.getByRole('button', { name: 'Open attached sketch Bigger logo' }).waitFor();
    await press('or Send as a DM');
    const people = sketch.locator('.sketch-dm-person');
    assert.equal(await people.count(), 7, 'everyone let in, and no one who waits');
    assert.equal(await sketch.getByRole('button', { name: 'Send DM', exact: true }).isDisabled(), true);
    await sketch.getByLabel('Priya Nair').check();
    await sketch.getByLabel('Ada Lovelace').check();
    // Every control is inside the window, and the drawing keeps a size worth drawing in.
    for (const label of ['Send to chat', 'or Send as a DM', 'Send DM', 'Cancel']) {
      const at = await sketch.getByRole('button', { name: label, exact: true }).boundingBox();
      assert.ok(at.x >= 0 && at.x + at.width <= width && at.y + at.height <= height, `${label} is on screen at ${width}: ${JSON.stringify(at)}`);
    }
    const editor = await sketch.locator('.inline-sketch-editor').boundingBox();
    assert.ok(editor.height >= 160, `the canvas is ${editor.height}px tall`);
    await shot('3-dm-picker');
    await press('Send DM');
    await sketch.waitFor({ state: 'detached' });
    await page.getByText('Your sketch is on its way to Priya Nair and Ada Lovelace as a DM.').waitFor();
    assert.equal(await page.locator('.msg.me').filter({ hasText: 'Red button' }).count(), 0, "a DM isn't in the chat");

    // Engineering is Priya, Bo, Ada, and Wren, who waits to be let in. Bo is ticked by name too.
    await page.getByRole('button', { name: 'Draw on a canvas', exact: true }).click();
    await drawOne('New icon');
    await press('or Send as a DM');
    await sketch.getByLabel('Bo Chen').check();
    const group = sketch.getByRole('group', { name: 'Groups' }).getByRole('checkbox', { name: 'Engineering, 3 of 4 people' });
    assert.ok(await group.evaluate((el) => el.indeterminate), 'one of its people is ticked');
    await group.check();
    const ticked = await people.filter({ has: page.locator('input:checked') }).allTextContents();
    assert.deepEqual(ticked.map((t) => t.replace(/^[A-Z]{2}(?=[A-Z][a-z])/, '')), ['Priya Nair', 'Bo Chen', 'Ada Lovelace']);
    const chip = await group.locator('xpath=..').boundingBox();
    assert.ok(chip.x >= 0 && chip.x + chip.width <= width, 'the group is on screen');
    await shot('4-dm-group');
    await press('Send DM');
    await sketch.waitFor({ state: 'detached' });
    await page.getByText('Your sketch is on its way to Priya Nair, Bo Chen and Ada Lovelace as a DM.').waitFor();
    const got = await page.evaluate(async () => {
      const { state, call } = await import('/src/app.ts');
      const { conversations } = await call('dm_conversations', { id: state.selected });
      const all = await Promise.all(conversations.map(async (c) => [c.with, (await call('dm_conversation', { id: state.selected, with: c.with })).messages]));
      return all.map(([who, messages]) => [who, messages.filter((m) => m.text === 'New icon' && m.picture).length]).filter(([, n]) => n).sort();
    });
    assert.deepEqual(got, [['m1', 1], ['m2', 1], ['m3', 1]], 'each gets it once, and no one else does');

    await page.getByRole('button', { name: 'Draw on a canvas', exact: true }).click();
    await drawOne('Just for Kenji');
    await sketch.getByLabel('Sketch name', { exact: true }).fill('Garden sign');
    await press('or Send as a DM');
    await sketch.getByLabel('Kenji Sato').check();
    await press('Send DM');
    const picture = page.locator('.dm-panel .dm-picture');
    await page.locator('.dm-panel .dm-lines').getByText('Just for Kenji').waitFor();
    await picture.locator('img').waitFor();
    await page.waitForFunction(() => { const b = document.querySelector('.dm-panel .dm-lines')?.parentElement; return b && b.scrollTop + b.clientHeight >= b.scrollHeight - 1; });
    assert.ok(await picture.locator('img').evaluate((el) => el.decode().then(() => el.naturalWidth > 50)));
    await page.waitForTimeout(500);
    await shot('5-dm');
    await picture.click();
    await page.locator('.image-scrim').waitFor();
    // A redraw behind the open picture replaces its button: closing goes back to the new one.
    await page.evaluate(async () => { document.querySelector('.dm-picture').dataset.old = '1'; (await import('/src/app.ts')).render(); });
    await page.locator('.dm-picture:not([data-old])').waitFor({ state: 'attached' });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.activeElement?.matches('.dm-picture:not([data-old])'));
    assert.deepEqual(errors, []);
    console.log(`${name}: PASS`);
  } finally {
    await browser.close();
  }
}

for (const [width, height] of [[1280, 860], [700, 760]]) await Promise.all([chromium, webkit].map((engine) => run(engine, width, height)));
