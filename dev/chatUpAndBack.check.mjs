// python3 scripts/check-ui.py --timeout 240 -- node dev/chatUpAndBack.check.mjs
// A reader scrolls up a little in a long chat to look at an earlier message, comes back to the end,
// and goes up a little again as a message arrives. Going up draws older messages above them, and a
// redraw at the end takes those off again, so a redraw made while they were at the end and shown
// once they had left it makes the thread much shorter under them. The message they read must move
// only as far as they scrolled. Runs in Chromium and WebKit, with pictures in the thread.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const ID = '01SEEDLOCAL';
const TURNS = 160;
const STEP_PX = 60;
const ROUNDS = 2;

const words = (n) => 'The relay keeps what it was sent for a day, then lets it go. '.repeat(n);
const picture = (i) => `![Picture ${i}](data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="320" height="${120 + (i % 4) * 60}"><rect width="320" height="400" fill="#9aa"/></svg>`).toString('base64')})`;
const events = Array.from({ length: TURNS }, (_, i) => ({
  type: 'posted', id: `q${i}`, at: 1_001 + i * 10, file: `q${i}.md`,
  text: [`Post ${i}. ${words(1 + (i % 3))}`, ...(i % 4 === 2 ? [picture(i)] : []), words(3)].join('\n\n'),
}));

const failed = [];

async function run(engine) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    await page.addInitScript(([key, events]) => { if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(events)); }, [`yoke-mock-thread-${ID}`, events]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none`);
    await page.locator(`[data-msg="q${TURNS - 1}#0"]`).waitFor();
    const box = await page.locator('.thread').boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    const wheel = async (steps, px) => { for (let i = 0; i < steps; i++) { await page.mouse.wheel(0, px); await page.waitForTimeout(16); } };
    const at = () => page.evaluate(() => { const t = document.querySelector('.thread'); return { drawn: t.querySelectorAll('[data-msg]').length, top: Math.round(t.scrollTop), fromEnd: Math.round(t.scrollHeight - t.clientHeight - t.scrollTop) }; });
    const arrives = (i) => page.evaluate(async ([ID, i]) => {
      const [{ render }, { chat }] = await Promise.all([import('/src/app.ts'), import('/src/chat.ts')]);
      chat.threads.set(ID, [...chat.threads.get(ID), { type: 'posted', id: `n${i}`, at: Date.now(), file: `n${i}.md`, text: `New ${i}` }]);
      render();
    }, [ID, i]);
    /** The message in the middle of the view, and where it is; or where `key` is now. */
    const reading = (key) => page.evaluate((key) => {
      const t = document.querySelector('.thread');
      const view = t.getBoundingClientRect();
      const mid = view.top + view.height / 2;
      const all = [...t.querySelectorAll('[data-msg]')];
      const m = key ? all.find((e) => e.dataset.msg === key) : all.find((e) => e.getBoundingClientRect().bottom > mid);
      return { key: m?.dataset.msg, top: m ? Math.round(m.getBoundingClientRect().top - view.top) : null };
    }, key);
    const drag = (px) => page.evaluate((px) => { document.querySelector('.thread').scrollTop += px; }, px);
    let n = 0;
    const leave = {
      'the wheel, a little': () => wheel(5, -STEP_PX),
      'the wheel, a little, and a second message arrives': async () => { await wheel(3, -STEP_PX); await arrives(++n); },
      'the scrollbar, a little': () => drag(-300),
      'the scrollbar, past what the end draws': () => drag(-12_000),
    };
    for (const [how, go] of Object.entries(leave)) for (let round = 0; round < ROUNDS; round++) {
      await page.evaluate(() => { const t = document.querySelector('.thread'); t.scrollTop = t.scrollHeight; });
      await page.waitForTimeout(500);
      // Up a little: the older messages are drawn. And back.
      await wheel(6, -STEP_PX);
      await page.waitForFunction(() => document.querySelectorAll('.thread [data-msg]').length > 60);
      await page.waitForTimeout(400);
      await wheel(8, STEP_PX);
      // A slow machine is still scrolling when the last wheel event returns.
      await page.waitForFunction(() => { const t = document.querySelector('.thread'); return t.scrollHeight - t.clientHeight - t.scrollTop <= 1; });
      await arrives(++n);
      await go();
      const before = await reading();
      await page.waitForFunction((id) => document.querySelector(`.thread [data-msg^="${id}#"]`), `n${n}`);
      await page.waitForTimeout(700);
      const after = await reading(before.key);
      const ok = after.top !== null && Math.abs(after.top - before.top) <= 2;
      if (!ok) failed.push(`${engine.name()}, up by ${how}: the message being read went from ${before.top}px to ${after.top === null ? 'off the page' : `${after.top}px`} (${JSON.stringify(await at())})`);
    }
  } finally { await browser.close(); }
}
await Promise.all([run(chromium), run(webkit)]);
assert.equal(failed.length, 0, `the chat moved under the reader ${failed.length} times:\n${failed.join('\n')}`);
console.log('ok');
