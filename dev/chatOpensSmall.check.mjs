// python3 scripts/check-ui.py --timeout 300 -- node dev/chatOpensSmall.check.mjs
// A long chat opens with its newest 30 messages. A reader who scrolls up gets the rest of a page
// drawn above once they stop, in Chromium and WebKit: a smooth scroll under way runs its full
// length first, the message being read stays where it is, and nothing older is drawn after that
// until Show earlier. Back at the end the chat draws 30 again, and a reader who goes up
// to where Show earlier is on screen stays there, with the project's details.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const ID = '01SEEDLOCAL';
const TURNS = 250;
const UP = 1500;
const events = Array.from({ length: TURNS }, (_, i) => [
  // Questions, since plain news from an agent folds under one line.
  { type: 'posted', id: `q${i}`, at: 1_001 + i * 10, file: `q${i}.md`, text: `Question ${i}?\n\nAnswer ${i}.\n\n${'A long paragraph of the answer. '.repeat(20)}` },
]).flat();

for (const engine of [chromium, webkit].filter((e) => !process.env.ENGINE || e.name() === process.env.ENGINE)) {
  const name = engine.name();
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(([key, events]) => localStorage.setItem(key, JSON.stringify(events)), [`yoke-mock-thread-${ID}`, events]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator(`.thread [data-msg="q${TURNS - 1}#0"]`).waitFor({ state: 'attached' });
    await page.waitForTimeout(1500);
    const drawn = () => page.evaluate(() => document.querySelectorAll('.thread .msg[data-msg]').length);
    assert.equal(await drawn(), 30, `${name}: opens with 30`);
    /** To the end, where the next redraw leaves 30 once the page is still, however late that is on this machine. */
    const backToEnd = async () => {
      await page.evaluate(() => { const t = document.querySelector('.thread'); t.scrollTop = t.scrollHeight; });
      await page.waitForTimeout(400);
      await page.evaluate(() => import('/src/app.ts').then((m) => m.render()));
      await page.waitForFunction(() => document.querySelectorAll('.thread .msg[data-msg]').length === 30, null, { timeout: 8000 }).catch(() => {});
      await page.waitForTimeout(400);
      assert.equal(await drawn(), 30, `${name}: back at the end it draws 30`);
    };

    const glide = await page.evaluate(async (up) => {
      const t = document.querySelector('.thread');
      const count = () => t.querySelectorAll('.msg[data-msg]').length;
      const from = t.scrollTop;
      const frames = [];
      t.scrollBy({ top: -up, behavior: 'smooth' });
      const began = performance.now();
      while (count() === 30 && performance.now() - began < 8000) {
        await new Promise(requestAnimationFrame);
        if (count() === 30) frames.push(t.scrollTop);
      }
      return { went: from - frames.at(-1), back: Math.max(0, ...frames.slice(1).map((f, i) => f - frames[i])), frames: frames.length, moving: new Set(frames).size, now: count() };
    }, UP);
    console.log(`${name}: a smooth scroll went ${Math.round(glide.went)}px of ${UP} over ${glide.moving} positions before ${glide.now} were drawn; furthest back in a frame ${glide.back}px`);
    assert.ok(glide.moving > 5, `${name}: the scroll was smooth`);
    assert.ok(Math.abs(glide.went - UP) <= 1, `${name}: the smooth scroll ran its full length`);
    assert.ok(glide.back <= 1, `${name}: it never went back down`);
    assert.equal(glide.now, 100, `${name}: a page is drawn once the reader stops`);

    // Again with the wheel, watching the message under the middle of the view in every frame.
    await backToEnd();
    const box = await page.locator('.thread').boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let i = 0; i < 20; i++) { await page.mouse.wheel(0, -60); await page.waitForTimeout(30); }
    const held = await page.evaluate(async () => {
      const t = document.querySelector('.thread');
      const count = () => t.querySelectorAll('.msg[data-msg]').length;
      let last = -1;
      while (last !== t.scrollTop) { last = t.scrollTop; await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); }
      const start = count();
      const mid = t.getBoundingClientRect().top + t.clientHeight / 2;
      const key = CSS.escape([...t.querySelectorAll('[data-msg]')].find((e) => e.getBoundingClientRect().bottom > mid).dataset.msg);
      const top = () => t.querySelector(`[data-msg="${key}"]`).getBoundingClientRect().top;
      const was = top();
      let moved = 0;
      const began = performance.now();
      let filled;
      while (performance.now() - (filled ?? began) < (filled ? 2000 : 8000)) {
        await new Promise(requestAnimationFrame);
        moved = Math.max(moved, Math.abs(top() - was));
        if (count() !== start) filled ??= performance.now();
      }
      return { start, now: count(), moved };
    });
    console.log(`${name}: after the wheel ${held.start} -> ${held.now} drawn; the message being read moved at most ${held.moved.toFixed(1)}px in any frame`);
    assert.deepEqual([held.start, held.now], [30, 100], `${name}: the page fills after the wheel stops`);
    assert.ok(held.moved <= 1, `${name}: the message being read stayed put`);

    await page.evaluate(() => { document.querySelector('.thread').scrollTop = 0; });
    await page.waitForTimeout(800);
    assert.equal(await drawn(), 100, `${name}: nothing older is drawn without a press`);
    assert.equal(await page.locator('.thread .chat-earlier').first().textContent(), 'Show 100 earlier (150 more)');

    // Straight to just below the top of the 30: the project's details stay in view there.
    await backToEnd();
    await page.evaluate(() => { document.querySelector('.thread').scrollTop = 10; });
    await page.waitForTimeout(1200);
    const atTop = await page.evaluate(() => { const t = document.querySelector('.thread'); return { top: t.scrollTop, drawn: t.querySelectorAll('.msg[data-msg]').length, details: t.querySelector('.facts-box').getBoundingClientRect().bottom > t.getBoundingClientRect().top }; });
    assert.deepEqual(atTop, { top: 10, drawn: 30, details: true }, `${name}: by the top the project's details stay in view`);
    if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/opens-small-${name}.png` });
    assert.deepEqual(errors, [], `${name}: no page errors`);
  } finally {
    await browser.close();
  }
}
console.log('ok');
