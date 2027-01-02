// python3 scripts/check-ui.py -- node dev/chatRedrawKeepsPlace.check.mjs
// A reader scrolled up in a long chat, gliding with the wheel while messages arrive below. Every
// arrival redraws the thread. The message they were reading must move exactly as far as their
// wheel moved it, never more, in Chromium and WebKit, no frame may throw the view to the top, and
// the redraws must leave the message being read in place rather than replace it with a copy.
// In WebKit a query container around the thread (main.chat's, for the narrow layout) reset the
// thread's scroll position to 0 whenever a redraw replaced its messages, so the check also
// replaces the thread's column itself and looks for a container among the thread's ancestors.
// Making the window narrower, then wider, leaves the message they read in place too.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const ID = '01SEEDLOCAL';
const TURNS = 150;
const STEPS = 24;
const STEP_PX = -40;

const events = Array.from({ length: TURNS }, (_, i) => [
  // Questions, since plain news from an agent folds under one line.
  { type: 'posted', id: `q${i}`, at: 1_001 + i * 10, file: `q${i}.md`, text: `Question ${i}?\n\nAnswer ${i}.\n\n${'A long paragraph of the answer. '.repeat(20)}\n\n${'And a second one. '.repeat(12)}` },
]).flat();

/** In the page: the message under the middle of the thread, and where its top is on screen. */
const reading = () => {
  const t = document.querySelector('.thread');
  const box = t.getBoundingClientRect();
  const middle = box.top + box.height / 2;
  // The innermost message whose box spans the middle line (a gap between two messages takes the next).
  const spans = [...t.querySelectorAll('[data-msg]')].filter((m) => m.getBoundingClientRect().bottom > middle);
  const under = spans.find((m) => m.getBoundingClientRect().top <= middle && ![...m.querySelectorAll('[data-msg]')].some((c) => spans.includes(c) && c.getBoundingClientRect().top <= middle)) ?? spans[0];
  return under ? { msg: under.dataset.msg, top: under.getBoundingClientRect().top - box.top, scrollTop: t.scrollTop } : null;
};

/** In the page: where message `msg`'s top is on screen now, and the thread's scroll position. */
const placeOf = (msg) => {
  const t = document.querySelector('.thread');
  const m = t.querySelector(`[data-msg="${CSS.escape(msg)}"]`);
  return { top: m ? m.getBoundingClientRect().top - t.getBoundingClientRect().top : null, scrollTop: t.scrollTop };
};

async function run(engine) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(([key, events]) => {
      if (sessionStorage.getItem('seeded')) return;
      sessionStorage.setItem('seeded', '1');
      localStorage.setItem(key, JSON.stringify(events));
    }, [`yoke-mock-thread-${ID}`, events]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator(`.thread [data-msg="q${TURNS - 1}#0"]`).waitFor({ state: 'attached' });
    await page.waitForTimeout(1500);
    await page.evaluate(() => { const t = document.querySelector('.thread'); t.scrollTop = t.scrollHeight - t.clientHeight - 4000; });
    await page.waitForTimeout(600);
    // No ancestor of the thread is a query container.
    const containers = await page.evaluate(() => {
      const out = [];
      for (let e = document.querySelector('.thread').parentElement; e; e = e.parentElement) {
        const type = getComputedStyle(e).containerType;
        if (type && type !== 'normal') out.push(`${e.tagName.toLowerCase()}${[...e.classList].map((c) => `.${c}`).join('')} (${type})`);
      }
      return out;
    });
    assert.deepEqual(containers, [], `${engine.name()}: no ancestor of the thread is a container`);
    // Replacing the thread's column, as a redraw does, keeps the scroll position.
    const swapped = await page.evaluate(() => new Promise((done) => {
      const t = document.querySelector('.thread');
      const before = t.scrollTop;
      const col = t.firstElementChild;
      t.replaceChildren(col.cloneNode(true));
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const after = t.scrollTop;
        // The app's own column goes back, at the place the reader had.
        t.replaceChildren(col);
        t.scrollTop = before;
        done({ before, after });
      }));
    }));
    console.log(`${engine.name()}: swapping the thread's column, scrollTop ${swapped.before} -> ${swapped.after}`);
    assert.ok(Math.abs(swapped.after - swapped.before) <= 1, `${engine.name()}: swapping the thread's column moved scrollTop ${swapped.before} -> ${swapped.after}`);
    await page.waitForTimeout(300);
    const box = await page.locator('.thread').boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    const start = await page.evaluate(reading);
    await page.evaluate((msg) => { window.__readNode = document.querySelector(`.thread [data-msg="${CSS.escape(msg)}"]`); }, start?.msg ?? '');
    assert.ok(start && start.scrollTop > 2000, `${engine.name()}: the reader starts well up the thread (${JSON.stringify(start)})`);

    // Messages arrive below while the wheel glides up; every frame is recorded.
    await page.evaluate(([id, msg, placeSrc]) => {
      const placeOf = new Function(`return (${placeSrc})`)();
      const frames = (window.__frames = []);
      const tick = () => { frames.push(placeOf(msg)); window.__raf = requestAnimationFrame(tick); };
      tick();
      import('/src/app.ts').then(({ call }) => {
        for (let n = 1; n <= 4; n++) setTimeout(() => void call('chat_record', { id, event: { type: 'posted', id: `arrive${n}`, at: Date.now(), file: `arrive${n}.md`, text: `Arrived while you read, ${n}.` } }), n * 90);
      });
    }, [ID, start.msg, placeOf.toString()]);
    for (let i = 0; i < STEPS; i++) {
      await page.mouse.wheel(0, STEP_PX);
      await page.waitForTimeout(16);
    }
    await page.locator('.thread [data-msg="arrive4#0"], .thread [data-msg^="arrive4"]').first().waitFor({ state: 'attached' }).catch(() => {});
    await page.waitForTimeout(800);
    const frames = await page.evaluate(() => { cancelAnimationFrame(window.__raf); return window.__frames; });
    const end = await page.evaluate(placeOf, start.msg);
    const arrived = await page.evaluate(() => document.querySelectorAll('.thread [data-msg^="arrive"]').length);
    const sameNode = await page.evaluate((msg) => window.__readNode === document.querySelector(`.thread [data-msg="${CSS.escape(msg)}"]`), start.msg);

    const wheeled = -STEPS * STEP_PX;
    const lowest = Math.min(...frames.map((f) => f.scrollTop));
    const lost = frames.filter((f) => f.top === null).length;
    console.log(`${engine.name()}: reading ${start.msg} at ${start.top.toFixed(1)}px, ${arrived} arrivals drawn, ${frames.length} frames; it ends at ${end.top?.toFixed(1)}px (the wheel moved it ${wheeled}px); scrollTop ${start.scrollTop} -> ${end.scrollTop}, lowest ${lowest}`);
    assert.ok(arrived >= 1, `${engine.name()}: the arrivals were drawn while the reader scrolled`);
    assert.ok(lowest > start.scrollTop - wheeled - 200, `${engine.name()}: no frame threw the view up the thread (lowest scrollTop ${lowest}, started at ${start.scrollTop})`);
    assert.equal(lost, 0, `${engine.name()}: the message being read stayed drawn in every frame`);
    assert.ok(sameNode, `${engine.name()}: the arrivals redrew the thread without replacing the message being read`);
    assert.ok(Math.abs(end.top - (start.top + wheeled)) <= 1, `${engine.name()}: the message being read moved ${(end.top - start.top).toFixed(1)}px, the wheel ${wheeled}px`);
    // The window crosses the width where the chat turns narrow, both ways, as they read further up.
    await page.evaluate(() => { const t = document.querySelector('.thread'); t.scrollTop += t.querySelector('[data-msg="q130#0"]').getBoundingClientRect().top - t.getBoundingClientRect().top - 40; });
    for (const width of [900, 1280]) {
      await page.waitForTimeout(500);
      await page.setViewportSize({ width, height: 860 });
      await page.waitForFunction((narrow) => document.querySelector('main').classList.contains('narrow') === narrow, width === 900);
      await page.waitForTimeout(300);
      const { top } = await page.evaluate(placeOf, 'q130#0');
      assert.ok(Math.abs(top - 40) <= 2, `${engine.name()}: at ${width}px wide the message being read is at ${top}px, not 40`);
    }

    // A message waiting for its answer: redraws that each land on a new second of its clock move the
    // clock alone, and a smooth scroll under way runs its full length.
    const waits = await page.evaluate(async (id) => {
      const { call, render } = await import('/src/app.ts');
      const { chat } = await import('/src/chat.ts');
      const until = async (f) => { for (const end = performance.now() + 15_000; !f() && performance.now() < end;) await new Promise((r) => setTimeout(r, 50)); return f(); };
      const t = document.querySelector('.thread');
      await call('chat_record', { id, event: { type: 'sent', id: 'waits', at: Date.now(), to: id, label: 'Concierge', text: 'Anyone there?' } });
      const msg = () => t.querySelector('[data-msg="waits"]');
      const clock = () => msg()?.parentElement.querySelector('[data-since]') ?? null;
      // Its first reply poll can change what the wait line says, once.
      if (!(await until(() => clock() && chat.stillAsking.has(id)))) return { ready: false };
      await new Promise((r) => setTimeout(r, 500));
      const [node, face, before] = [msg(), clock(), clock().textContent];
      t.scrollTop = t.scrollHeight - t.clientHeight - 600;
      await new Promise((r) => setTimeout(r, 500));
      const from = t.scrollTop;
      const frames = [];
      let raf;
      const tick = () => { frames.push(t.scrollTop); raf = requestAnimationFrame(tick); };
      const now = Date.now;
      let ahead = 0;
      Date.now = () => now() + ahead;
      t.scrollBy({ top: 300, behavior: 'smooth' });
      tick();
      for (let n = 0; n < 4; n++) { await new Promise((r) => setTimeout(r, 40)); ahead += 1000; render(); }
      const after = clock()?.textContent;
      await new Promise((r) => setTimeout(r, 1200));
      cancelAnimationFrame(raf);
      Date.now = now;
      return { ready: true, sameMessage: node === msg(), sameClock: face === clock(), before, after, moved: Math.round(t.scrollTop - from), back: frames.some((y, i) => i > 0 && y < frames[i - 1] - 1) };
    }, ID);
    console.log(`${engine.name()}: a waiting message redrawn on new seconds, ${JSON.stringify(waits)}`);
    assert.ok(waits.ready, `${engine.name()}: the waiting message shows its clock`);
    assert.ok(waits.sameMessage && waits.sameClock, `${engine.name()}: a new second leaves the waiting message in place`);
    assert.notEqual(waits.after, waits.before, `${engine.name()}: its clock moved on`);
    assert.ok(Math.abs(waits.moved - 300) <= 1 && !waits.back, `${engine.name()}: the smooth scroll ran its full length (${waits.moved} of 300)`);
    assert.deepEqual(errors, [], `${engine.name()}: no page errors`);
  } finally {
    await browser.close();
  }
}

/** The Library too: with the cursor in its search box and the list scrolled past it, a refresh leaves the
 *  list where it was. WebKit scrolled back to the box, a frame after the redraw gave it focus again. */
async function library(engine) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 700 } });
    await page.goto(`${process.env.YOKE_MOCK_URL}?library=demo&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const add = (titles) => page.evaluate(async (titles) => {
      const { call, state } = await import('/src/app.ts');
      for (const title of titles) await call('library_add', { id: state.selected, item: { kind: 'text', title, text: 'Words' } });
    }, titles);
    await add(Array.from({ length: 40 }, (_, i) => `Note ${i}`));
    await page.locator('nav.side').getByRole('button', { name: 'Library', exact: true }).click();
    await page.locator('.lib-item', { hasText: 'Note 39' }).waitFor();
    await page.getByLabel('Search the Library').click();
    await page.keyboard.type('note');
    await page.keyboard.press('ArrowLeft');
    await page.evaluate(() => { document.querySelector('main.library').scrollTop = 600; });
    await page.waitForTimeout(500);
    // A teammate's item, which the Library's own refresh brings within 10 s.
    await add(['Note from a teammate']);
    await page.locator('.lib-item', { hasText: 'Note from a teammate' }).waitFor({ state: 'attached' });
    await page.waitForTimeout(500);
    const after = await page.evaluate(() => {
      const box = document.activeElement;
      return [document.querySelector('main.library').scrollTop, box.className, box.value, box.selectionStart, box.selectionEnd];
    });
    console.log(`${engine.name()}: the Library after a refresh: ${after}`);
    assert.deepEqual(after, [600, 'lib-search', 'note', 3, 3], `${engine.name()}: the Library's place, and its search box's focus, words and caret`);
  } finally {
    await browser.close();
  }
}

for (const engine of [chromium, webkit]) await run(engine);
await Promise.all([chromium, webkit].map(library));
console.log('ok');
