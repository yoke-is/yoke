// Headless check of the browser web app at phone width: chat, the Board and a task's panel each fit
// the screen with no sideways scrolling, in Chromium and WebKit, for an invited person.
//   python3 scripts/check-ui.py -- node dev/phoneWidth.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? 'evidence/phone';
await mkdir(out, { recursive: true });
const viewport = { width: 390, height: 844 };

/** Visible elements whose box reaches past the screen's right edge, and how wide the page scrolls. */
const overflow = (page) => page.evaluate((w) => {
  const wide = [];
  for (const el of document.querySelectorAll('body *')) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0 || r.right <= w + 1) continue;
    // Inside a box that scrolls or clips sideways is fine: that box is what fits.
    let clipped = false;
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (s.overflowX !== 'visible' && p.getBoundingClientRect().right <= w + 1) { clipped = true; break; }
    }
    if (getComputedStyle(el).visibility === 'hidden' || clipped) continue;
    wide.push(`${el.tagName.toLowerCase()}.${[...el.classList].join('.')} right=${Math.round(r.right)}`);
  }
  return { page: document.documentElement.scrollWidth, body: document.body.scrollWidth, wide: wide.slice(0, 12) };
}, viewport.width);

for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport, isMobile: name === 'chromium', hasTouch: true });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const fits = async (view) => {
      const o = await overflow(page);
      await page.screenshot({ path: `${out}/phone-${name}-${view}.png` });
      console.log(`${name} ${view}:`, JSON.stringify(o));
      assert.equal(o.page, viewport.width, `${name} ${view}: the page scrolls sideways to ${o.page}px`);
      assert.deepEqual(o.wide, [], `${name} ${view}: past the right edge`);
    };
    await page.goto(`${process.env.YOKE_MOCK_URL}?mode=guest&access=collaborator&signedin=1&update=none&filed=1`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.thread .msg[data-msg]').first().waitFor();
    await page.getByRole('textbox', { name: 'Message', exact: true }).waitFor();
    await fits('chat');

    await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
    const card = page.locator('main.board .card:not(.epic-card)').first();
    await card.waitFor();
    await fits('board');
    // Nothing inside the Board scrolls sideways either: Epics and every lane sit on screen.
    const board = await page.evaluate((w) => {
      const main = document.querySelector('main.board .board-main');
      const boxes = [...document.querySelectorAll('main.board :is(.epics, .lane)')].map((el) => {
        const r = el.getBoundingClientRect();
        return { name: el.querySelector('h3')?.textContent ?? el.className, left: Math.round(r.left), right: Math.round(r.right) };
      });
      return { sideways: main.scrollWidth - main.clientWidth, off: boxes.filter((b) => b.left < 0 || b.right > w + 1), count: boxes.length };
    }, viewport.width);
    console.log(`${name} board columns:`, JSON.stringify(board));
    assert.equal(board.sideways, 0, `${name}: the Board scrolls sideways by ${board.sideways}px`);
    assert.deepEqual(board.off, [], `${name}: Board columns off screen`);
    assert.ok(board.count >= 5, `${name}: found ${board.count} Board columns`);

    await card.click();
    const drawer = page.locator('.drawer');
    await drawer.waitFor();
    // The panel redraws as its details arrive, so read its box once it holds one.
    const box = await page.waitForFunction(() => {
      const r = document.querySelector('.drawer')?.getBoundingClientRect();
      return r && r.width > 0 ? { x: r.x, width: r.width } : null;
    }).then((h) => h.jsonValue());
    assert.ok(box.x >= 0 && box.x + box.width <= viewport.width + 1, `${name}: the task panel spans ${JSON.stringify(box)}`);
    await fits('item');
    // The whole title reads, and the panel's content scrolls inside it, not the page.
    const panel = await drawer.evaluate((el) => {
      const t = el.querySelector('.task-title');
      return { cut: t.scrollWidth - t.clientWidth, scrolls: getComputedStyle(el.querySelector('.task-panel-content')).overflowY };
    });
    console.log(`${name} task panel:`, JSON.stringify(panel));
    assert.ok(panel.cut <= 1, `${name}: the task's title is cut by ${panel.cut}px`);
    assert.equal(panel.scrolls, 'auto');
    assert.deepEqual(errors, []);
    console.log(`${name} ${viewport.width}×${viewport.height}: chat, board and task panel fit`);
  } finally {
    await browser.close();
  }
}
