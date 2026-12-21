// Headless check that an inline sketch stays usable in a short window, in Chromium and WebKit: the
// thread never covers the sketch's header, the canvas gives up height first, a window too short even
// for the smallest canvas scrolls the sketch in its slot, and the mention list above the message box
// still opens whole while a sketch is open. In a chat too narrow for the channels list beside the
// thread, the list stays in view above it, one row that scrolls, at every window height.
//   python3 scripts/check-ui.py --timeout 400 -- node dev/sketchShortWindow.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';

const box = (page, sel) => page.locator(sel).first().evaluate((el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, height: r.height }; });
// What a click at the centre of the element would land on.
const reaches = (locator) => locator.evaluate((el) => { const r = el.getBoundingClientRect(); const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return !!hit && (hit === el || el.contains(hit)); });

async function run(name, browser) {
  // quote: Annotate on an image, which opens the sketch above a reply quote of it.
  // A narrow chat gets five channels, more than its list's row holds, so the row has to scroll.
  const open = async (width, height, { quote = true } = {}) => {
    const page = await browser.newPage({ viewport: { width, height } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?media${width < 1000 ? '&demochannels&channelagents' : ''}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const media = page.locator('.message-media', { has: page.locator('img[alt="Option A"]') }).first();
    await media.waitFor();
    await media.scrollIntoViewIfNeeded();
    await media.locator('img').hover();
    await media.getByRole('button', { name: 'Annotate' }).click();
    await page.locator('.inline-sketch .excalidraw').waitFor({ timeout: 20000 });
    if (!quote) await page.locator('.reply-quote button.reply-cancel').click();
    await page.waitForTimeout(1000);
    assert.equal(await page.locator('.reply-quote').count() > 0, quote, `${name}: reply quote ${quote ? 'open' : 'closed'}`);
    return { page, errors };
  };
  const common = async (page, label, height) => {
    const keep = page.locator('.inline-sketch').getByRole('button', { name: 'Keep draft' });
    assert.ok(await reaches(keep), `${label}: Keep draft takes a click`);
    const thread = await box(page, '.thread');
    const sketch = await box(page, '.inline-sketch');
    assert.ok(thread.bottom <= sketch.top + 0.5, `${label}: the thread (bottom ${thread.bottom}) stays above the sketch (top ${sketch.top})`);
    const footer = await box(page, '.inline-sketch > footer');
    assert.ok(footer.bottom <= sketch.bottom + 0.5, `${label}: the sketch's footer stays inside its border`);
    assert.ok((await box(page, '.vc-box')).bottom <= height, `${label}: the message box is in view`);
    return { keep, sketch };
  };

  // The channels list above the thread keeps a row in view and scrolls to its last channel, which
  // takes a click; the sketch's Keep draft still does too.
  const channels = async (page, label) => {
    const list = page.locator('main.chat .thread-box > .channels');
    const shown = await box(page, 'main.chat .thread-box > .channels');
    assert.ok(shown.height >= 30, `${label}: the channels list stays in view while sketching, got ${shown.height}px`);
    assert.ok(shown.bottom <= (await box(page, '.thread')).top + 0.5, `${label}: the channels list runs above the thread`);
    const rows = list.locator('.channel-row');
    assert.equal(await rows.count(), 5, `${label}: every channel is listed`);
    assert.ok(await reaches(rows.first()), `${label}: the first channel takes a click`);
    const sizes = await list.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
    assert.ok(sizes.scroll > sizes.client, `${label}: the channels overflow the row (${sizes.scroll} > ${sizes.client}), so it has to scroll`);
    assert.equal(await reaches(rows.last()), false, `${label}: the last channel starts out of view`);
    // Wheel steps, as a person scrolls: WebKit hit-tests a script's scrollLeft only a frame later.
    const wheel = async (dx) => {
      const at = await list.boundingBox();
      await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
      for (let i = 0; i < 10; i++) await page.mouse.wheel(dx, 0);
    };
    const settles = async (locator) => { for (let i = 0; i < 20; i++) { if (await reaches(locator)) return true; await page.waitForTimeout(50); } return false; };
    await wheel(100);
    assert.ok(await settles(rows.last()), `${label}: the list scrolls to its last channel, which takes a click`);
    await wheel(-100);
    assert.ok(await settles(rows.first()), `${label}: the list scrolls back to its first channel`);
    assert.ok(await reaches(page.locator('.inline-sketch').getByRole('button', { name: 'Keep draft' })), `${label}: Keep draft takes a click`);
  };

  for (const [width, height] of [[1280, 860], [1280, 1000], [760, 860]]) {
    const label = `${name} ${width}x${height}`;
    const { page, errors } = await open(width, height);
    const { keep } = await common(page, label, height);
    if (width === 760) await channels(page, label);
    const thread = await box(page, '.thread');
    assert.ok(thread.height >= 60, `${label}: the thread keeps a few lines, got ${thread.height}px`);
    const editor = await box(page, '.inline-sketch-editor');
    if (height === 1000) assert.equal(Math.round(editor.height), 340, `${label}: a tall enough window keeps the full canvas`);
    else assert.ok(editor.height >= 140 && editor.height < 340, `${label}: the canvas gives up height, got ${editor.height}px`);
    await page.screenshot({ path: `${out}/${name}-sketch-${width}x${height}.png` });

    if (width === 1280 && height === 860) {
      // The mention list opens above the message box, over the sketch, and the composer clips neither
      // end of it. Sampled in its left column, beside the canvas: Excalidraw's own layers draw over the
      // list's middle, on main too, which is a separate bug.
      const text = page.locator('.vc-box .vc-text');
      await text.click();
      await text.pressSequentially('@');
      const list = page.locator('.mentions');
      await list.waitFor();
      const shown = await list.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const at = (y) => { const hit = document.elementFromPoint(r.x + 30, y); return !!hit && el.contains(hit); };
        return { top: r.top, topReached: at(r.top + 6), bottomReached: at(r.bottom - 6) };
      });
      assert.ok(shown.topReached && shown.bottomReached, `${label}: the mention list is drawn whole (top ${shown.top})`);
      await page.screenshot({ path: `${out}/${name}-sketch-mentions.png` });
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('.inline-sketch').count(), 1, `${label}: Escape closes the mention list, not the sketch`);
      await text.fill('');
    }
    await keep.click({ timeout: 3000 });
    await page.locator('.inline-sketch').waitFor({ state: 'detached', timeout: 5000 });
    assert.deepEqual(errors, []);
    await page.close();
  }

  {
    // No reply quote: the sketch alone fits a 1280x860 window at full size.
    const label = `${name} no quote 1280x860`;
    const { page, errors } = await open(1280, 860, { quote: false });
    await common(page, label, 860);
    assert.equal(Math.round((await box(page, '.inline-sketch-editor')).height), 340, `${label}: full canvas`);
    assert.deepEqual(errors, []);
    await page.close();
  }

  {
    // Between the two: the canvas is at its floor, the sketch scrolls in its slot, and the list is still in view.
    const label = `${name} 760x700`;
    const { page, errors } = await open(760, 700);
    assert.ok((await box(page, '.thread')).height >= 64, `${label}: the thread keeps 64px`);
    assert.ok((await box(page, '.thread')).bottom <= (await box(page, '.sketch-slot')).top + 0.5, `${label}: the thread stays above the sketch`);
    assert.ok((await box(page, '.vc-box')).bottom <= 700, `${label}: the message box is in view`);
    const scroller = page.locator('.sketch-slot');
    await scroller.evaluate((el) => { el.scrollTop = 0; });
    await channels(page, label);
    await scroller.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    assert.ok(await reaches(page.locator('.inline-sketch').getByRole('button', { name: 'Attach sketch' })), `${label}: Attach sketch takes a click at the bottom of the slot`);
    await page.screenshot({ path: `${out}/${name}-sketch-760x700.png` });
    assert.deepEqual(errors, []);
    await page.close();
  }

  {
    // The app's smallest window: the sketch scrolls in its slot and every part of it is still reached.
    const label = `${name} 760x520`;
    const { page, errors } = await open(760, 520);
    const editor = await box(page, '.inline-sketch-editor');
    assert.ok(editor.height >= 140, `${label}: the canvas keeps its floor, got ${editor.height}px`);
    const slot = await box(page, '.sketch-slot');
    assert.ok(slot.bottom <= (await box(page, '.reply-quote')).top + 0.5, `${label}: the sketch's slot ends above the reply quote`);
    assert.ok((await box(page, '.vc-box')).bottom <= 520, `${label}: the message box is in view`);
    assert.ok((await box(page, '.vc-box')).height >= 240, `${label}: the message box keeps its height`);
    assert.ok((await box(page, '.thread')).height >= 40, `${label}: the thread keeps 40px`);
    const scroller = page.locator('.sketch-slot');
    await scroller.evaluate((el) => { el.scrollTop = 0; });
    await channels(page, label);
    const keep = page.locator('.inline-sketch').getByRole('button', { name: 'Keep draft' });
    assert.ok(await reaches(keep), `${label}: Keep draft takes a click at the top of the slot`);
    await scroller.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    assert.ok(await reaches(page.locator('.inline-sketch').getByRole('button', { name: 'Attach sketch' })), `${label}: Attach sketch takes a click at the bottom of the slot`);
    await page.screenshot({ path: `${out}/${name}-sketch-760x520.png` });
    assert.deepEqual(errors, []);
    await page.close();
  }
}

for (const [name, type] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await type.launch({ headless: true, ...(name === 'chromium' && process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  try { await run(name, browser); } finally { await browser.close(); }
}
console.log('ok');
