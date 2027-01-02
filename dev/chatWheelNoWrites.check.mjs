// python3 scripts/check-ui.py --timeout 300 -- node dev/chatWheelNoWrites.check.mjs
// A reader scrolls up a long chat with the wheel while answers land for turns above them that were
// still being worked on. Each answer redraws the thread and adds height above the reader. While the wheel moves, the app must
// not write the thread's scroll position at all, in Chromium and WebKit: a write stops a trackpad
// glide, and after a long redraw it throws the reader back to where the page last saw them. Nor may
// the answers push the message being read down the screen. Show earlier, pressed right after a
// wheel step, draws soon and leaves the messages on screen where they were, whatever came in
// below them meanwhile.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const ID = '01SEEDLOCAL';
const TURNS = 150;
const ABOVE = 125;
/** Turns above the reader still waiting for their answer. Each grows by only about 8px: its "Received" goes
 *  as the answer's line comes. */
const WAITING = 24;
/** The wheel goes on this many steps after the app has the answers: an app that holds the drawing
 *  while the wheel moves draws them only once it stops. */
const AFTER = 20;
/** Wheel steps, at most, for the app to get the answers: 40ms or more apart, they outlast its 4 s
 *  between reads. Counted, not timed, since a busy machine takes fewer steps in the same time. */
const STEPS = 130;
/** STEPS of 20px keep the reader below the turns that grow, which start 3000px above. */
const STEP_PX = -20;
/** How soon after a wheel step a write counts as made during the wheel. */
const DURING_MS = 200;

const events = Array.from({ length: TURNS }, (_, i) => [
  // Questions, since plain news from an agent folds under one line.
  { type: 'posted', id: `q${i}`, at: 1_001 + i * 10, file: `q${i}.md`, text: `Question ${i}?\n\nAnswer ${i}.\n\n${'A long paragraph of the answer. '.repeat(20)}` },
  // Turns still being worked on, above where the reader reads. An answer adds a thread's line to each.
  ...(i >= ABOVE - WAITING && i < ABOVE ? [{ type: 'sent', id: `w${i}`, at: 1_002 + i * 10, to: ID, label: 'Concierge', text: `Still waiting on ${i}` }] : []),
]).flat();

/** In the page: log every write the app makes to the thread's scroll position. */
function instrument() {
  const log = (window.__writes = []);
  const wheels = (window.__wheels = []);
  addEventListener('wheel', () => wheels.push(performance.now()), { capture: true, passive: true });
  const mine = (el) => el instanceof Element && el.classList?.contains('thread') && !window.__harness;
  const where = () => (new Error().stack ?? '').split('\n').slice(2, 5).map((l) => l.trim().replace(/\?[^:)]*/g, '').replace(/^.*\/src\//, 'src/')).join(' < ');
  const top = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
  Object.defineProperty(Element.prototype, 'scrollTop', {
    configurable: true,
    get: top.get,
    set(v) { if (mine(this)) log.push({ at: performance.now(), from: top.get.call(this), to: v, by: where() }); top.set.call(this, v); },
  });
  for (const name of ['scrollTo', 'scrollBy', 'scroll']) {
    const was = Element.prototype[name];
    Element.prototype[name] = function (...a) { if (mine(this)) log.push({ at: performance.now(), from: this.scrollTop, to: name === 'scrollBy' ? this.scrollTop + a[0].top : `${name}(${JSON.stringify(a)})`, by: where() }); return was.apply(this, a); };
  }
}

async function run(engine) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(([key, events]) => {
      if (sessionStorage.getItem('seeded')) return;
      sessionStorage.setItem('seeded', '1');
      // Sent within the day, so the app still polls for their answers (each 4 s).
      localStorage.setItem(key, JSON.stringify(events.map((e) => (e.type === 'sent' && /^w/.test(e.id) ? { ...e, at: Date.now() - 3_600_000 } : e))));
    }, [`yoke-mock-thread-${ID}`, events]);
    await page.addInitScript(instrument);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none&nopush`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator(`.thread [data-msg="q${TURNS - 1}#0"]`).waitFor({ state: 'attached' });
    await page.waitForTimeout(1500);
    // The reader starts a few screens below the waiting turns.
    await page.evaluate((last) => {
      window.__harness = true;
      const t = document.querySelector('.thread');
      const w = t.querySelector(`[data-msg="${last}"]`);
      t.scrollTop = w.getBoundingClientRect().top - t.getBoundingClientRect().top + t.scrollTop + 3000;
      window.__harness = false;
    }, `w${ABOVE - 1}`);
    // The chat opened with its newest 30 turns. It draws the older ones, the first waiting turns among
    // them, once the reader has left the end and is still: over a second later on a busy machine.
    await page.locator(`.thread [data-msg="w${ABOVE - WAITING}"]`).waitFor({ state: 'attached' });
    await page.waitForTimeout(800);
    const above = await page.evaluate((last) => { const t = document.querySelector('.thread'); return t.querySelector(`[data-msg="${last}"]`).getBoundingClientRect().bottom < t.getBoundingClientRect().top; }, `w${ABOVE - 1}`);
    assert.ok(above, `${engine.name()}: the waiting turns start above the view`);
    const gapSrc = `() => { const t = document.querySelector('.thread'); const y = (sel) => t.querySelector(sel).getBoundingClientRect().top; return y('[data-msg="q${ABOVE}#0"]') - y('[data-msg="w${ABOVE - WAITING}"]'); }`;
    const before = await page.evaluate(`(${gapSrc})()`);
    const box = await page.locator('.thread').boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    const start = await page.evaluate(() => performance.now());
    // Where the message under the middle of the view sits, frame by frame, beside the scroll
    // position: what the reader sees move, apart from what the wheel moved.
    await page.evaluate(() => {
      const t = document.querySelector('.thread');
      const mid = t.getBoundingClientRect().top + t.clientHeight / 2;
      // Or the next one down, when the middle falls in the gap between two.
      const m = [...t.querySelectorAll('[data-msg]')].find((e) => e.getBoundingClientRect().bottom > mid);
      const key = m.dataset.msg;
      const seen = (window.__seen = []);
      const tick = () => { const e = t.querySelector(`[data-msg="${CSS.escape(key)}"]`); seen.push({ at: performance.now(), top: e.getBoundingClientRect().top, scrollTop: t.scrollTop }); window.__tick = requestAnimationFrame(tick); };
      tick();
    });

    // Answers land for all the waiting turns once the wheel moves up, and the app is told once, when all
    // are saved. Most of the growth is each turn's "Not filed yet" line, which waits for a read of the
    // tasks, at most one every 4 s: answers read one by one got it 4 s apart.
    await page.mouse.wheel(0, STEP_PX);
    await page.evaluate(async ([id, first, count]) => {
      const { call } = await import('/src/app.ts');
      for (let n = first; n < first + count; n++) await call('chat_record', { id, event: { type: 'reply', id: `w${n}`, at: Date.now(), file: `w${n}.md`, seq: null, is_final: true, text: `The answer to w${n}.\n\n${'It took a while to find. '.repeat(12)}` } });
      await window.__TAURI_INTERNALS__.invoke('plugin:event|emit', { event: 'thread-changed', payload: id });
    }, [ID, ABOVE - WAITING, WAITING]);
    // The app has every answer, and the read of the tasks that lets it draw their lines.
    const arrived = () => page.evaluate(async ([id, first, count]) => {
      const { chat } = await import('/src/chat.ts');
      const answered = new Set((chat.threads.get(id) ?? []).filter((e) => e.type === 'reply').map((e) => e.id));
      return Array.from({ length: count }, (_, i) => `w${first + i}`).every((w) => answered.has(w) && !chat.beadsUnread.get(id)?.has(w));
    }, [ID, ABOVE - WAITING, WAITING]);
    let left = AFTER;
    for (let step = 0; step < STEPS && left > 0; step++) {
      await page.mouse.wheel(0, STEP_PX);
      await page.waitForTimeout(40);
      if (left < AFTER || (await arrived())) left--;
    }
    const end = await page.evaluate(() => performance.now());
    // Without this, answers that came only after the wheel stopped would pass, with nothing held back.
    assert.equal(left, 0, `${engine.name()}: the app had the answers while the wheel moved, ${AFTER} steps before it stopped (${AFTER - left} steps)`);
    // On a busy machine the drawing can come late: the growth is judged below.
    await page.waitForFunction(`(${gapSrc})() - ${before} > 100`, null, { timeout: 10_000 }).catch(() => {});
    await page.waitForTimeout(500);
    const seen = await page.evaluate(() => { cancelAnimationFrame(window.__tick); return window.__seen; });
    // What the reader saw the message do besides follow their own scrolling, frame by frame: the
    // scroll position moves by their wheel and by what the app wrote (to hold the place once they
    // stopped), so a frame's movement on screen and its wheel movement cancel out.
    const appWrites = await page.evaluate(() => window.__writes.filter((w) => typeof w.to === 'number').map((w) => ({ at: w.at, by: w.to - w.from })));
    let strayed = 0;
    for (let i = 1; i < seen.length; i++) {
      const wrote = appWrites.filter((w) => w.at > seen[i - 1].at && w.at <= seen[i].at).reduce((sum, w) => sum + w.by, 0);
      strayed += seen[i].top - seen[i - 1].top + seen[i].scrollTop - seen[i - 1].scrollTop - wrote;
    }
    console.log(`${engine.name()}: the message being read moved ${Math.round(strayed)}px besides following the wheel`);
    await page.waitForTimeout(500);
    const { writes, wheels } = await page.evaluate(() => ({ writes: window.__writes, wheels: window.__wheels, }));
    const grew = (await page.evaluate(`(${gapSrc})()`)) - before;
    const during = writes.filter((w) => w.at >= start && w.at <= end + DURING_MS && wheels.some((at) => w.at >= at && w.at - at < DURING_MS));
    console.log(`${engine.name()}: ${wheels.length} wheel steps over ${Math.round(end - start)}ms, the waiting turns above grew ${Math.round(grew)}px, ${during.length} scroll writes by the app during the wheel`);
    for (const w of during.slice(0, 5)) console.log(`  write at ${Math.round(w.at - start)}ms: ${w.from} -> ${w.to} by ${w.by}`);
    assert.ok(grew > 100, `${engine.name()}: the answers above are drawn once the reader stops (${Math.round(grew)}px)`);
    assert.equal(during.length, 0, `${engine.name()}: the app wrote the thread's scroll position ${during.length} times during the wheel`);
    // Writing nothing must not leave the growth above to push what they read down the screen.
    assert.ok(Math.abs(strayed) <= 1, `${engine.name()}: the message being read moved ${Math.round(strayed)}px besides following the wheel`);
    const pressed = await page.evaluate(async (id) => {
      const { chat } = await import('/src/chat.ts');
      const t = document.querySelector('.thread');
      const frames = async (n) => { for (let i = 0; i < n; i++) await new Promise(requestAnimationFrame); };
      window.__harness = true;
      t.scrollTop = 200;
      window.__harness = false;
      await new Promise((done) => setTimeout(done, 600));
      const first = [...t.querySelectorAll('[data-msg]')].find((e) => e.getBoundingClientRect().bottom > t.getBoundingClientRect().top + 40);
      const key = CSS.escape(first.dataset.msg);
      const top = () => t.querySelector(`[data-msg="${key}"]`).getBoundingClientRect().top;
      const drawn = () => t.querySelectorAll('[data-msg]').length;
      const was = { top: top(), drawn: drawn() };
      // A step of no length: WebKit scrolls for one a script sends, and that movement is the reader's.
      t.dispatchEvent(new WheelEvent('wheel', { deltaY: 0, bubbles: true }));
      // Waiting for the wheel to stop, so drawn along with the earlier messages.
      chat.threads.set(id, [...chat.threads.get(id), { type: 'posted', id: 'below', at: Date.now(), file: 'below.md', text: 'It came in below. '.repeat(60) }]);
      t.querySelector('.chat-earlier:not(.chat-later)').click();
      const pressedAt = performance.now();
      // On a busy machine the app draws nothing until a few frames have come on time, so a second can be too few frames.
      for (let n = 0; drawn() === was.drawn && (n < 20 || performance.now() - pressedAt < 1000); n++) await frames(1);
      const soon = drawn() - was.drawn;
      const after = Math.round(performance.now() - pressedAt);
      await new Promise((done) => setTimeout(done, 600));
      return { soon, after, moved: top() - was.top };
    }, ID);
    console.log(`${engine.name()}: Show earlier right after a wheel step drew ${pressed.soon} more messages ${pressed.after}ms later and moved the one being read ${Math.round(pressed.moved)}px`);
    assert.ok(pressed.soon > 0, `${engine.name()}: Show earlier is drawn within a second, or 20 frames`);
    assert.ok(Math.abs(pressed.moved) <= 1, `${engine.name()}: Show earlier moved the message being read ${Math.round(pressed.moved)}px`);
    assert.deepEqual(errors, [], `${engine.name()}: no page errors`);
  } finally {
    await browser.close();
  }
}

// ENGINE=webkit (or chromium) runs one engine only.
for (const engine of [chromium, webkit].filter((e) => !process.env.ENGINE || e.name() === process.env.ENGINE)) await run(engine);
console.log('ok');

