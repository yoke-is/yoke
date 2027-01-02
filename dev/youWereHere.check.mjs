// Headless check, in Chromium and WebKit (the app's engine), of the mark New messages and Send leave
// on the rail: someone's message leaves a reader further up where they are, with a New messages pill.
// Pressing it goes to the end, as sending does, and a gray dot marks the message that was at the
// reading position. It stays, then fades out; pressing it puts the reader back where they were; a
// newer press or send replaces it.
//   python3 scripts/check-ui.py --timeout 300 -- node dev/youWereHere.check.mjs [OUT_DIR]
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { record, seedThread } from './threadFixture.mjs';

const out = process.argv[2] ?? null;
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
/** How far the message being read may end up from where it was. The thread scrolls by whole pixels,
 *  so each time it puts the reader back can be half a pixel off: once as their message is drawn,
 *  once as the dot takes them back, and once as older messages are then drawn above them. */
const ROUNDING_PX = 1.5;

for (const [engine, type, executablePath] of [['chromium', chromium, process.env.CHROME_PATH], ['webkit', webkit]]) {
  console.log(engine);
  const browser = await type.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(30_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.clock.install();
    await seedThread(page, []);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor();
    await page.locator('.thread [data-msg="q149#0"]').waitFor({ state: 'attached' });

    const place = () => page.evaluate(() => {
      const t = document.querySelector('.thread');
      const box = t.getBoundingClientRect();
      const m = [...t.querySelectorAll('[data-msg]')].find((m) => m.getBoundingClientRect().bottom > box.top);
      return { fromEnd: Math.round(t.scrollHeight - t.scrollTop - t.clientHeight), msg: m?.dataset.msg, offset: m ? m.getBoundingClientRect().top - box.top : null };
    });
    const scrollUp = async (px) => {
      await page.evaluate((px) => { const t = document.querySelector('.thread'); t.scrollTop = t.scrollHeight - t.clientHeight - px; }, px);
      await page.clock.runFor(100);
    };
    const send = async (text) => {
      const box = page.locator('.composer-wrap .vc-text');
      await box.fill(text);
      await box.press('Enter');
      await page.locator('.thread .msg', { hasText: text }).first().waitFor({ state: 'attached' });
      await page.clock.runFor(200);
    };
    const dot = page.locator('.rail .rail-back');
    const pill = page.locator('.chat-new-messages');
    let posts = 0;
    /** A message comes in up the thread: the view stays put until New messages is pressed. */
    const arriveAndGo = async (text) => {
      const before = await place();
      const id = `post${++posts}`;
      await record(page, { type: 'posted', id, at: Date.now(), file: `${id}.md`, text });
      await page.locator('.thread .msg', { hasText: text }).first().waitFor({ state: 'attached' });
      await page.clock.runFor(200);
      const after = await place();
      assert.equal(after.msg, before.msg, `it leaves the reader where they are (${JSON.stringify(before)} -> ${JSON.stringify(after)})`);
      assert.ok(Math.abs(after.offset - before.offset) <= ROUNDING_PX, `at the same offset (${after.offset} vs ${before.offset})`);
      await pill.click();
      await page.clock.runFor(200);
    };
    /** Send from up the thread: it goes to the end by itself. */
    const sendFromUp = async (text) => {
      await send(text);
      const { fromEnd } = await place();
      assert.ok(fromEnd <= 1, `sending goes to the end (left ${fromEnd}px above it)`);
      assert.equal(await pill.isVisible(), false, 'and offers nothing');
    };

    // Read part-way up, then a message comes in.
    await scrollUp(2400);
    const reading = await place();
    await arriveAndGo('A message from someone else');
    const after = await place();
    console.log(`reading ${JSON.stringify(reading)}; after New messages ${JSON.stringify(after)}`);
    assert.ok(after.fromEnd <= 1, `New messages goes to the end (left ${after.fromEnd}px above it)`);
    assert.equal(await pill.isVisible(), false, 'the pill goes once at the end');
    await dot.waitFor();
    const look = await dot.evaluate((d) => {
      const s = getComputedStyle(d, '::before');
      const rail = d.closest('.rail').getBoundingClientRect();
      return { fill: s.backgroundColor, stroke: s.boxShadow, y: d.getBoundingClientRect().top + d.offsetHeight / 2 - rail.top, label: d.getAttribute('aria-label') };
    });
    console.log(`dot: ${JSON.stringify(look)}`);
    assert.equal(look.fill, 'rgb(207, 204, 196)', 'a gray fill');
    assert.match(look.stroke, /rgb\(107, 105, 98\)/, 'a darker gray stroke');
    assert.equal(look.label, 'Back to where you were reading');
    // The dot sits where the reading position is on the rail's scale of the whole thread.
    const expectY = await page.evaluate((key) => {
      const t = document.querySelector('.thread');
      return (t.querySelector(`[data-msg="${CSS.escape(key)}"]`).offsetTop / t.scrollHeight) * t.clientHeight;
    }, reading.msg);
    assert.ok(Math.abs(look.y - expectY) <= 2, `the dot is at the message that was being read (${look.y} vs ${expectY})`);
    if (out) await page.locator('.thread-box').screenshot({ path: `${out}/you-were-here-${engine}${tag}.png` });

    // Shown in full for 30 seconds from the press, then fading out over 4. CSS animations run on the
    // real clock, so read the fade's timing and seek it rather than wait.
    const fade = await dot.evaluate((d) => {
      const a = d.getAnimations()[0];
      const { delay, duration } = a.effect.getTiming();
      const at = (t) => { a.currentTime = t; return Number(getComputedStyle(d).opacity); };
      const r = { delay, duration, before: at(delay - 1000), mid: at(delay + duration / 2), end: at(delay + duration) };
      a.currentTime = 0;
      return r;
    });
    console.log(`fade: ${JSON.stringify(fade)}`);
    assert.ok(fade.delay > 29_000 && fade.delay <= 30_000, 'starts fading 30 seconds after the press');
    assert.equal(fade.duration, 4_000, 'fades slowly');
    assert.equal(fade.before, 1);
    assert.ok(fade.mid > 0 && fade.mid < 1);
    assert.equal(fade.end, 0);
    await page.clock.runFor(33_000);
    assert.equal(await dot.count(), 1, 'still there while it fades');
    await page.clock.runFor(1_500);
    assert.equal(await dot.count(), 0, 'gone once faded');

    // Pressing it goes back to that spot.
    await scrollUp(1800);
    const second = await place();
    await sendFromUp('A question from up here');
    await dot.waitFor();
    // A newer one replaces the mark: one dot, at the newer place.
    await scrollUp(3200);
    const third = await place();
    await sendFromUp('Another question');
    assert.equal(await dot.count(), 1, 'one mark at a time');
    await dot.click();
    await page.clock.runFor(200);
    const back = await place();
    console.log(`second ${JSON.stringify(second)}; third ${JSON.stringify(third)}; back ${JSON.stringify(back)}`);
    assert.equal(back.msg, third.msg, 'back at the message that was being read at the newest send');
    assert.ok(Math.abs(back.offset - third.offset) <= ROUNDING_PX, `at the same offset (${back.offset} vs ${third.offset})`);
    assert.equal(await dot.count(), 0, 'the mark has done its job');
    // The reader stays there as older messages are drawn above them, then doesn't move at all as the
    // thread polls. A chat opens on its newest 30, and draws the rest of a page once scrolling has been
    // still a while, which the browser's own scroll events can hold off.
    const drawn = () => page.locator('.thread [data-msg]').count();
    for (let i = 0; i < 100 && await drawn() <= 30; i++) await page.clock.runFor(100);
    assert.ok(await drawn() > 30, 'older messages are drawn above');
    const filled = await place();
    await page.clock.runFor(3_000);
    const stays = await place();
    console.log(`older messages drawn ${JSON.stringify(filled)}; three seconds on ${JSON.stringify(stays)}`);
    assert.equal(stays.msg, third.msg);
    assert.ok(Math.abs(stays.offset - third.offset) <= ROUNDING_PX, `kept there (${stays.offset} vs ${third.offset})`);
    assert.equal(stays.offset, filled.offset, 'not moved by the polls');

    // Sending from the end follows the end, with no pill and no mark.
    await scrollUp(0);
    await send('From the end');
    assert.ok((await place()).fromEnd <= 1, 'still at the end');
    assert.equal(await pill.isVisible(), false, 'no pill at the end');
    assert.equal(await dot.count(), 0, 'no mark when the reader was already at the end');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
console.log('you-were-here check passed');
