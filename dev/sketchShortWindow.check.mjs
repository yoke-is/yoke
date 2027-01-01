// Headless check that an inline sketch stays usable in a short window, in Chromium and WebKit: the
// thread never covers the sketch's header, the canvas gives up height first, a window too short even
// for the smallest canvas scrolls the sketch in its slot, and the mention list above the message box
// still opens whole while a sketch is open.
//   python3 scripts/check-ui.py --timeout 400 -- node dev/sketchShortWindow.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { openReplies } from './threadFixture.mjs';

const out = process.argv[2] ?? '.';

const box = (page, sel) => page.locator(sel).first().evaluate((el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, height: r.height }; });
// What a click at the centre of the element would land on.
const reaches = (locator) => locator.evaluate((el) => { const r = el.getBoundingClientRect(); const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return !!hit && (hit === el || el.contains(hit)); });

async function run(name, browser) {
  // quote: Sketch on an image, which opens the sketch above a reply quote of it.
  const open = async (width, height, { quote = true } = {}) => {
    const page = await browser.newPage({ viewport: { width, height } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?media`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await openReplies(page, 'Option A');
    const media = page.locator('.message-media', { has: page.locator('img[alt="Option A"]') }).first();
    await media.waitFor();
    await media.locator('img').hover();
    await media.getByRole('button', { name: 'Sketch' }).click();
    await page.locator('.inline-sketch .excalidraw').waitFor({ timeout: 20000 });
    await page.getByRole('button', { name: 'Collapse sketch back above the message box' }).click();
    if (!quote) await page.locator('.reply-quote button.reply-cancel').click();
    await page.waitForTimeout(1000);
    assert.equal(await page.locator('.reply-quote').count() > 0, quote, `${name}: reply quote ${quote ? 'open' : 'closed'}`);
    return { page, errors };
  };
  const common = async (page, label, height) => {
    const keep = page.locator('.inline-sketch').getByRole('button', { name: 'Save as draft' });
    assert.ok(await reaches(keep), `${label}: Save as draft takes a click`);
    const thread = await box(page, '.thread-list');
    const sketch = await box(page, '.inline-sketch');
    assert.ok(thread.bottom <= sketch.top + 0.5, `${label}: the thread (bottom ${thread.bottom}) stays above the sketch (top ${sketch.top})`);
    const footer = await box(page, '.inline-sketch > footer');
    assert.ok(footer.bottom <= sketch.bottom + 0.5, `${label}: the sketch's footer stays inside its border`);
    assert.ok((await box(page, '.vc-box')).bottom <= height, `${label}: the message box is in view`);
    return { keep, sketch };
  };

  // Beside the channels list and the Agents panel the message box is narrow. An open sketch takes the
  // chat's width instead, so its drawing tools can all be picked.
  for (const width of [1100, 1150, 1200]) {
    const { page, errors } = await open(width, 860, { quote: false });
    assert.ok(await page.locator('.thread-box > .channels').isVisible() && await page.locator('aside.panel').isVisible(), `${name} ${width}: the channels list and the Agents panel are showing`);
    for (const tool of ['selection', 'rectangle', 'eraser']) {
      const picker = page.locator('.inline-sketch label', { has: page.locator(`[data-testid="toolbar-${tool}"]`) });
      assert.ok(await reaches(picker), `${name} ${width}: the ${tool} tool takes a click`);
    }
    await page.screenshot({ path: `${out}/${name}-sketch-tools-${width}.png` });
    assert.deepEqual(errors, []);
    await page.close();
  }

  for (const [width, height] of [[1280, 860], [1280, 1000], [760, 860]]) {
    const label = `${name} ${width}x${height}`;
    const { page, errors } = await open(width, height);
    const { keep } = await common(page, label, height);
    const thread = await box(page, '.thread-list');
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
    // An annotated picture is work to keep, so Save as draft closes the sketch only once it has a name.
    await page.locator('.inline-sketch input[aria-label="Sketch name"]').fill('Short window');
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
    // The app's smallest window: the sketch scrolls in its slot and every part of it is still reached.
    const label = `${name} 760x520`;
    const { page, errors } = await open(760, 520);
    const editor = await box(page, '.inline-sketch-editor');
    assert.ok(editor.height >= 140, `${label}: the canvas keeps its floor, got ${editor.height}px`);
    const slot = await box(page, '.sketch-slot');
    assert.ok(slot.bottom <= (await box(page, '.reply-quote')).top + 0.5, `${label}: the sketch's slot ends above the reply quote`);
    assert.ok((await box(page, '.vc-box')).bottom <= 520, `${label}: the message box is in view`);
    assert.ok((await box(page, '.vc-field')).height >= 52, `${label}: the line being typed keeps its height`);
    assert.ok(await reaches(page.locator('.thread-panel .vc button', { hasText: /^Send$/ }).last()), `${label}: Send takes a click`);
    assert.ok((await box(page, '.thread-list')).height >= 24, `${label}: the thread keeps a line`);
    const scroller = page.locator('.sketch-slot');
    await scroller.evaluate((el) => { el.scrollTop = 0; });
    const keep = page.locator('.inline-sketch').getByRole('button', { name: 'Save as draft' });
    assert.ok(await reaches(keep), `${label}: Save as draft takes a click at the top of the slot`);
    await scroller.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    assert.ok(await reaches(page.locator('.inline-sketch').getByRole('button', { name: 'Send to chat' })), `${label}: Send to chat takes a click at the bottom of the slot`);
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
