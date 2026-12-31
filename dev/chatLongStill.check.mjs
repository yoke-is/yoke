// python3 scripts/check-ui.py --timeout 240 -- node dev/chatLongStill.check.mjs
// The message being read never moves by itself. In this Mac's own WebKit (dev/webkitHost.swift;
// macOS only), a reader glides up and down a long chat, stopping to read, while everything a busy
// project sends arrives: answers and progress above them and below, which show as the line of a
// question's thread, messages, pictures, status lines, notices, redraws, and a page that freezes.
// It fails if
//  - in any frame, the chat grew above the message being read by more than 1 px that the app didn't
//    make up for in the same frame, or
//  - the reader wasn't scrolled by all of a glide's own steps, within 1 px, before the next one, or
//  - after any glide, what the app's corrections left over adds up to more than their rounding
//    (ROUNDING_PX).
// The message being read is the first whole one in the upper half of the view, or the one that
// fills it: the one the chat holds. TRACE=1 prints each frame it moved in and what had just arrived.
// SLOW=200 sends each thing that many ms later, so fewer arrive in a round, as on a slow Mac.
// STARVE=1 (with --timeout 400) pauses the page's process at random while the reader scrolls, as a
// Mac swamped by other work does. What that breaks shows in few runs: count how many of 20 or more
// fail without a fix before trusting that none do with it.
import assert from 'node:assert/strict';
import { host } from './webkitHost.mjs';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
assert.equal(process.platform, 'darwin', 'This check needs macOS: it runs in the WebKit the Mac app uses.');
const ID = '01SEEDLOCAL';
const TURNS = 150;
/** A turn waiting for an answer sits after every one of these: half of them above the reader, half
 *  below, and enough of both to last the run. */
const WAITING_AFTER = Array.from({ length: 60 }, (_, i) => 84 + i);

/** In the page, before the app loads. */
function inPage(ID, TURNS, WAITING_AFTER, SLOW, STARVE) {
  /** A picture of `height` px, as a file with a known size. */
  const picture = (height) => {
    const c = document.createElement('canvas');
    c.width = 320; c.height = height;
    const g = c.getContext('2d');
    g.fillStyle = '#9aa'; g.fillRect(0, 0, 320, height);
    return c.toDataURL('image/png');
  };
  const words = (n) => 'The relay keeps what it was sent for a day, then lets it go. '.repeat(n);
  const reply = (i) => [
    `Post ${i}. ${words(1 + (i % 3))}`,
    ...(i % 5 === 2 ? [`![Picture ${i}](${picture(120 + (i % 4) * 60)})`] : []),
    `- First point of ${i}\n- Second point of ${i}`,
    words(1 + (i % 4)),
    ...(i % 3 === 0 ? [`\`\`\`\n${Array.from({ length: 2 + (i % 5) }, (_, n) => `line ${n} of post ${i}`).join('\n')}\n\`\`\``] : []),
  ].join('\n\n');
  const BOTS = [100, 104, 108, 112, 128, 132];
  // Each with its line in the thread's file, which stays its own when a picture is put among them.
  localStorage.setItem(`yoke-mock-thread-${ID}`, JSON.stringify(Array.from({ length: TURNS }, (_, i) => [
    { type: 'posted', id: `q${i}`, at: 1_001 + i * 10, file: `q${i}.md`, text: reply(i) },
    ...(WAITING_AFTER.includes(i) ? [{ type: 'sent', id: `w${i}`, at: Date.now() - 3_600_000 + i, to: ID, label: 'Concierge', text: `Still waiting on ${i}` }] : []),
    // Exchanges with another chat's agent, which status notes join later.
    ...(BOTS.includes(i) ? [{ type: 'bot', id: `bot${i}`, at: 1_002 + i * 10, alias: 'helper', role: 'me', from: 'me', text: `@helper look at ${i}` }] : []),
  ]).flat().map((e, line) => ({ ...e, line }))));

  // The 15 s poll that brings what agents and people send comes every 300 ms.
  const every = window.setInterval.bind(window);
  window.setInterval = (f, ms, ...rest) => every(f, ms === 15_000 ? 300 : ms, ...rest);

  // What the app moves the chat by, whichever way it does.
  const thread = () => document.querySelector('.thread');
  const top = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
  let mine = false;
  let appMoved = 0;
  /** The last of what happened, for a failure to print: each scroll sent, each position the page
   *  heard of, each frame, and each move by the app with where the messages near the view then were. */
  const log = [];
  const noted = (what, value) => { log.push([Math.round(performance.now()), what, value]); if (log.length > 3000) log.shift(); };
  addEventListener('wheel', (e) => noted('wheel', -e.deltaY), { capture: true, passive: true });
  addEventListener('scroll', (e) => { if (e.target === thread()) noted('scroll', top.get.call(e.target)); }, { capture: true, passive: true });
  const lines = (some) => some.map((l) => l.join(' ')).join('\n');
  const near = (at) => [...at].filter(([, m]) => m.bottom > -400 && m.top < 1000).map(([key, m]) => `${key} ${Math.round(m.top)}..${Math.round(m.bottom)}`).join(', ');
  const counted = (el, move) => {
    if (mine || !(el instanceof Element) || !el.closest('.thread')) return move();
    const t = el.closest('.thread');
    const from = top.get.call(t);
    const value = move();
    const by = top.get.call(t) - from;
    appMoved += by;
    if (by) noted('app', `${from} by ${by}: ${near(places(t))}`);
    return value;
  };
  Object.defineProperty(Element.prototype, 'scrollTop', { configurable: true, get: top.get, set(v) { counted(this, () => top.set.call(this, v)); } });
  for (const name of ['scrollTo', 'scrollBy', 'scroll', 'scrollIntoView']) {
    const was = Element.prototype[name];
    Element.prototype[name] = function (...a) { return counted(this, () => was.apply(this, a)); };
  }
  const focus = HTMLElement.prototype.focus;
  HTMLElement.prototype.focus = function (...a) { return counted(this, () => focus.apply(this, a)); };

  const arrived = {};
  const answered = [], pictures = [];
  /** Messages whose picture couldn't be shown in some frame: a line then says so, which grows them. */
  const unshown = new Set();
  /** Of those, how many landed above the reader. */
  const above = {};
  const broke = [];
  const recent = [];
  const strays = [];
  let scrolled = 0, left = 0, frames = 0, grewAbove = 0, clamped = 0;
  const blind = [];
  /** Each message near the view: where its top and bottom are, from the view's top. */
  const places = (t) => {
    const view = t.getBoundingClientRect();
    const at = new Map();
    for (const m of t.querySelectorAll('[data-msg]')) {
      // A message folded away is where its fold's line is.
      const fold = m.closest('.chat-fold:not([open])');
      const r = (fold ?? m).getBoundingClientRect();
      if (r.bottom < view.top - 2000) continue;
      if (r.top > view.bottom + 2000) break;
      at.set(m.dataset.anchor ?? m.dataset.msg, { msg: m.dataset.msg, folded: !!fold, top: r.top - view.top, bottom: r.bottom - view.top });
    }
    return at;
  };
  /** The message being read once the reader has scrolled by `by`. */
  const reading = (at, by, height) => {
    let cut = null;
    for (const [key, r] of at) {
      if (r.folded || r.bottom + by <= 0) continue;
      if (r.top + by >= -0.5) return r.top + by < height / 2 || !cut ? key : cut;
      cut ??= key;
    }
    return cut;
  };
  let was = null;
  /** Look twice in each frame: as it starts, before the app moves anything, and as it is about to be
   *  drawn, since a size observer is told of what it was just given after everything the app does as
   *  the frame starts. With the first look alone, the app's move would show only in the next frame,
   *  mixed with what the reader scrolled meanwhile if the page then froze. With the second alone, a
   *  move made after it and undone as the next frame starts would never show. */
  const watch = () => requestAnimationFrame(() => {
    look('start');
    const drawn = new ResizeObserver(() => { drawn.disconnect(); look('frame'); watch(); });
    drawn.observe(thread());
  });
  const look = (when) => {
    const t = thread();
    const at = places(t);
    const scrollTop = top.get.call(t);
    for (const m of t.querySelectorAll('.message-image.missing')) unshown.add(m.closest('[data-msg]')?.dataset.msg);
    noted(when, scrollTop);
    if (was) {
      if (when === 'frame') frames++;
      const reader = appMoved - (scrollTop - was.scrollTop);
      scrolled += reader;
      const strayed = (key) => {
        const from = was.at.get(key);
        // As the chat does: a message that got another identity is found by its place in its turn.
        const to = from && (at.get(key) ?? [...at.values()].find((m) => m.msg === from.msg));
        return to ? to.top - from.top - reader : null;
      };
      const key = reading(was.at, reader, t.clientHeight);
      const landed = strayed(key);
      if (landed === null) blind.push(`${key} after ${recent.slice(-4).join(', ')}`);
      else {
        // A paused page's frame is long enough for the chat to grow and then the reader to scroll.
        // What grew below the message they were reading then moved the one they came to, and nothing
        // they saw. Which came first can't be told here, so an unpaused page gets no such allowance.
        const before = reading(was.at, 0, t.clientHeight);
        const held = STARVE ? strayed(before) : null;
        const [moved, stray] = held !== null && Math.abs(held) < Math.abs(landed) ? [before, held] : [key, landed];
        left += stray;
        if (Math.abs(appMoved) >= 1) grewAbove++;
        if (Math.abs(stray) > 1) strays.push({ at: Math.round(performance.now()), key: moved, px: Math.round(stray * 10) / 10, reader: Math.round(reader), app: Math.round(appMoved), after: recent.slice(-4).join(', '), was: near(was.at), now: near(at), log: strays.length < 2 ? lines(log.slice(-300)) : '' });
      }
    }
    if (scrollTop <= 0 || scrollTop >= t.scrollHeight - t.clientHeight - 1) clamped++;
    appMoved = 0;
    was = { at, scrollTop };
  };

  let app;
  window.check = {
    ready: () => {
      if (!document.querySelector('html[data-mock-ready]') || !thread()?.querySelector(`[data-msg="q${TURNS - 1}#0"]`)) return false;
      if (app === undefined) { app = null; void Promise.all(['app', 'chat'].map((f) => import(`${location.origin}/src/${f}.ts`))).then((m) => { app = m; }, (e) => { app = undefined; window.check.why = String(e); }); }
      return !!app;
    },
    /** Whether the messages above every waiting turn are drawn. If not, scroll up, since at the end
     *  the chat goes back to drawing only its newest messages, and press Show earlier. */
    earlier: () => {
      if (thread().querySelector(`[data-msg="q${WAITING_AFTER[0] - 20}#0"]`)) return true;
      mine = true;
      top.set.call(thread(), 200);
      mine = false;
      thread().querySelector('.chat-earlier:not(.chat-later)')?.click();
      return false;
    },
    /** Put the reader in the middle of the waiting turns. */
    place: () => {
      const t = thread();
      mine = true;
      top.set.call(t, t.querySelector(`[data-msg="q${WAITING_AFTER[30]}#0"]`).getBoundingClientRect().top - t.getBoundingClientRect().top + top.get.call(t));
      mine = false;
    },
    /** Watch every frame from here on. */
    start: () => {
      setTimeout(watch, 500);
      return document.visibilityState;
    },
    /** Everything a busy project sends, one kind after another, until `stop`. */
    busy: () => {
      const [{ call, render, showNotice, state }, { chat, forgetThread }] = app;
      const record = (event) => void call('chat_record', { id: ID, event: { at: Date.now(), ...event } });
      const waiting = WAITING_AFTER.map((i) => `w${i}`);
      const nearby = WAITING_AFTER.map((i) => `q${i}`);
      let n = 0;
      // Each kind takes the next of what it changes from above the reader, then from below, in turn.
      const taken = {};
      const take = (kind, from) => {
        const id = (taken[kind] = (taken[kind] ?? 0) + 1) % 2 ? from.shift() : from.pop();
        const m = id !== undefined && thread().querySelector(`[data-msg="${id}"], [data-msg="${id}#0"]`);
        if (m && m.getBoundingClientRect().bottom < thread().getBoundingClientRect().top) above[kind] = (above[kind] ?? 0) + 1;
        return id;
      };
      const answer = () => { const w = take('answer', waiting); if (w) answered.push(w); if (w) record({ type: 'reply', id: w, file: `${w}.md`, seq: null, is_final: true, text: `The answer to ${w}.` }); return !!w; };
      const kinds = {
        status: () => { const agents = state.status.get(ID)?.agents ?? []; const a = agents[n % Math.max(1, agents.length)]; if (!a) return false; a.state = a.state === 'busy' ? 'idle' : 'busy'; render(); return true; },
        progress: () => { const w = waiting[(n * 7) % waiting.length]; if (!w) return false; record({ type: 'reply', id: w, file: `${w}.${n}.md`, seq: n, is_final: false, text: `Working on it, step ${n}. ${words(1 + (n % 3))}` }); return true; },
        answer,
        message: () => { record({ type: 'posted', id: `post${n}`, file: `post${n}.md`, text: `A message while you read, number ${n}. ${words(1 + (n % 3))}` }); return true; },
        notice: () => { showNotice(state.notice ? null : `Yoke couldn't reach the relay. ${words(1 + (n % 3))}`); return true; },
        // In its place in the history, as one that was late to sync is.
        picture: () => {
          const near = take('picture', nearby);
          if (!near) return false;
          const key = `yoke-mock-thread-${ID}`;
          const history = JSON.parse(localStorage.getItem(key));
          const i = history.findIndex((e) => e.id === near);
          localStorage.setItem(key, JSON.stringify(history.toSpliced(i + 1, 0, { type: 'posted', id: `picture${n}`, line: 1_000_000 + n, at: history[i].at, file: `picture${n}.md`, text: `![Picture](${picture(200)})` })));
          pictures.push({ id: `picture${n}#0`, next: history[i + 1].type === 'posted' ? `${history[i + 1].id}#0` : history[i + 1].id });
          void call('chat_history', { id: ID }).then((events) => {
            // Read whole again: the chat's own copy would put the picture after everything it has.
            forgetThread(ID);
            chat.threads.set(ID, events);
            render();
          });
          return true;
        },
        note: () => { const i = BOTS[n % BOTS.length]; record({ type: 'bot', id: `bot${i}`, alias: 'helper', role: 'note', from: '', text: `helper stopped listening ${n}` }); return true; },
        redraw: () => { render(); webkit.messageHandlers.check.postMessage('redraw'); return true; },
        freeze: () => { render(); for (const from = performance.now(); performance.now() - from < 350;); return true; },
      };
      const names = Object.keys(kinds);
      const next = () => {
        if (window.check.stopped) return;
        const kind = names[n++ % names.length];
        try {
          if (kinds[kind]()) { arrived[kind] = (arrived[kind] ?? 0) + 1; recent.push(`${kind} ${Math.round(performance.now())}`); }
        } catch (e) { broke.push(`${kind}: ${e}`); }
        setTimeout(next, 90 + (n * 53) % 140 + SLOW);
      };
      next();
    },
    stop: () => { window.check.stopped = true; },
    /** A jump as short as one can be: made after the last look before a frame is drawn, and undone
     *  as the next one starts. */
    jump: () => requestAnimationFrame(() => {
      const last = new ResizeObserver(() => {
        last.disconnect();
        thread().scrollBy({ top: 20, behavior: 'instant' });
        requestAnimationFrame(() => thread().scrollBy({ top: -20, behavior: 'instant' }));
      });
      last.observe(thread());
    }),
    /** So far: how far the reader scrolled, what the app's corrections left over, how many there were, the frames,
     *  and the fewest answers or pictures that landed on one side of the reader. */
    sums: () => JSON.stringify({ scrolled, left, grew: grewAbove, frames, lands: Math.min(...['answer', 'picture'].flatMap((k) => [above[k] ?? 0, (arrived[k] ?? 0) - (above[k] ?? 0)])) }),
    /** What happened from `from` ms on, a line each. */
    log: (from) => lines(log.filter(([ms]) => ms >= from)),
    result: () => JSON.stringify({ frames, grewAbove, clamped, blind, strays, arrived, above, broke, missing: [...answered.filter((id) => !/1 reply/.test(thread().querySelector(`.thread-bar[data-thread="${id}"]`)?.textContent)), ...pictures.filter(({ id, next }) => {
      const all = [...thread().querySelectorAll('[data-msg]')].map((m) => m.dataset.msg);
      return all.slice(all.indexOf(id)).find((m) => !m.startsWith('picture')) !== next || !thread().querySelector(`[data-msg="${id}"] .message-image:not(.missing) img`);
    }).map(({ id }) => id)], unshown: [...unshown] }),
  };
}

const open = host(`(${inPage})(${JSON.stringify(ID)}, ${TURNS}, ${JSON.stringify(WAITING_AFTER)}, ${Number(process.env.SLOW) || 0}, ${!!process.env.STARVE});`, 'silent&signedin=1&update=none&slowimages=400');
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** A flick: quick at first, then slower and slower, as a trackpad's own glide is. */
const flick = (first, steps) => Array.from({ length: steps }, (_, i) => Math.max(1, Math.round(first * (1 - i / steps) ** 2)) );
const up = (steps) => steps;
const down = (steps) => steps.map((px) => -px);
/** Up and down by the same in all, so the reader stays among what arrives. */
const GLIDES = [up(flick(60, 40)), down(flick(40, 30)), up(Array(24).fill(12)), down(flick(70, 45)), up(flick(30, 60)), down(Array(30).fill(9)), up(flick(80, 20)), down(flick(50, 40))];
const ROUNDS = 2;
/** How much has to happen for the run to tell: how often the chat grows above the reader in each
 *  round, and in all, the frames drawn and the answers and pictures landing on each side of the
 *  reader. The slower the Mac, the less happens in a round, so one that falls short goes on, up and
 *  back down by the same, until it gets there; for this long in all, as a chat that doesn't grow
 *  never would. */
const GROWS = 8;
const FRAMES = 500;
const LANDS = 5;
const LONGER_MS = process.env.STARVE ? 150_000 : 60_000;
const LONGER = [up(flick(30, 40)), down(flick(30, 40))];
/** The scroll position is whole pixels, so a correction leaves the message up to half a pixel out.
 *  The next one puts that right and can be as much out itself: 1 px between them, and no more
 *  however many follow, while the reader is still. A scroll starts that afresh: half a pixel more. */
const ROUNDING_PX = 1.5;

const page = open();
let failed = 0;
try {
  for (let tries = 0; !(await page.js('window.check?.ready() ?? false')); tries++) {
    assert.ok(tries < 150, `the chat was drawn: ${await page.js('JSON.stringify([location.href, document.readyState, document.querySelectorAll("[data-msg]").length, window.check?.why ?? null])')}`);
    await sleep(200);
  }
  await sleep(1500);
  for (let tries = 0; !(await page.js('check.earlier()')); tries++) {
    assert.ok(tries < 20, 'Show earlier drew the earlier messages');
    await sleep(1500);
  }
  await page.js('check.place()');
  await sleep(1500);
  assert.equal(await page.js('check.start()'), 'visible', 'the page is drawn as one on screen');
  await sleep(1000);
  const paused = { pauses: 0, ms: 0 };
  let calm = null;
  const starve = async () => { if (process.env.STARVE) calm = await page.starve(); };
  const feed = async () => { const was = await calm?.(); calm = null; paused.pauses += was?.pauses ?? 0; paused.ms += was?.ms ?? 0; };
  await starve();
  await page.js('check.busy()');
  const off = [], told = [];
  const grew = [];
  let worst = 0;
  // On a Mac busy with other work, WebKit can scroll by a whole glide on screen and tell the page
  // only when the next one starts. So small scrolls, there and back, bring the page any steps it
  // hasn't heard of. What is missing after that is lost.
  const start = JSON.parse(await page.js('check.sums()')).scrolled;
  let sentInAll = 0;
  const unheard = async () => sentInAll - (JSON.parse(await page.js('check.sums()')).scrolled - start);
  const missing = async () => {
    let px = await unheard();
    let scrolls = 0;
    if (Math.abs(px) <= 1) return { px, scrolls };
    // A page still being paused can take longer than this to hear.
    await feed();
    for (; Math.abs(px) > 1 && scrolls < 5; scrolls++) {
      await page.glide([4, -4]);
      await sleep(1500);
      px = await unheard();
    }
    await starve();
    return { px, scrolls };
  };
  let i = 0;
  let late = false;
  const glide = async (steps) => {
    // Every other glide starts as a redraw goes on the page, which it does a moment after it is made.
    if (i % 2) { await page.said(); await sleep(40 + (i * 11) % 50); }
    const before = JSON.parse(await page.js('check.sums()'));
    const began = await page.js('performance.now()');
    const sent = await page.glide(steps);
    // Different each time, so the next glide starts at every point of a redraw.
    await sleep(700 + (i * 37) % 200);
    sentInAll += sent;
    // Before the next glide, which goes the other way: what each of them lost could cancel out.
    const wrong = off.length;
    const { px, scrolls } = await missing();
    // A paused page can hear of the rest only as the next glide starts, so there a glide is lost
    // when the next one doesn't bring it. An unpaused page gets no such allowance.
    const wait = process.env.STARVE && Math.abs(px) > 1 && !late;
    late = wait;
    if (Math.abs(px) > 1 && !wait) {
      off.push(`glide ${i + 1}: ${px.toFixed(1)}px of it never scrolled the reader`);
      sentInAll -= px;
    }
    const now = JSON.parse(await page.js('check.sums()'));
    const left = now.left - before.left;
    worst = Math.max(worst, Math.abs(left));
    if (Math.abs(left) > ROUNDING_PX + scrolls / 2) off.push(`glide ${i + 1}: the app's corrections left the message ${left.toFixed(1)}px from its place`);
    // The first two are enough to go by, and each is long.
    if (off.length > wrong && told.length < 2) told.push(`glide ${i + 1}, ms by ms:\n${await page.js(`check.log(${began - 300})`)}`);
    i++;
    return now;
  };
  let longer = LONGER_MS;
  for (let round = 0, before = 0; round < ROUNDS; round++) {
    let now;
    for (const steps of GLIDES) now = await glide(steps);
    const short = () => now.grew - before < GROWS || (round === ROUNDS - 1 && (now.frames <= FRAMES || now.lands < LANDS));
    while (longer > 0 && short()) {
      const from = Date.now();
      for (const steps of LONGER) now = await glide(steps);
      longer -= Date.now() - from;
    }
    grew.push(now.grew - before);
    before = now.grew;
  }
  if (late) await glide(LONGER[0]);
  await feed();
  if (process.env.STARVE) console.log(`The page's process was paused ${paused.pauses} times, for ${paused.ms} ms in all`);
  await page.js('check.stop()');
  await sleep(1500);
  const r = JSON.parse(await page.js('check.result()'));
  console.log(`${r.frames} frames, ${i} glides, the app made up for growth above in ${grew.join(' and ')} frames of its two rounds; arrived: ${Object.entries(r.arrived).map(([k, n]) => `${n} ${k}${r.above[k] ? ` (${r.above[k]} above)` : ''}`).join(', ')}; not drawn in place: ${r.missing.join(', ') || 'none'}; at an end in ${r.clamped} frames, no message followed in ${r.blind.length}; at most ${worst.toFixed(1)}px of rounding in a glide`);
  for (const line of off) console.log(`FAIL ${line}`);
  for (const s of r.strays.slice(0, process.env.TRACE ? 99 : 5)) console.log(`FAIL ${s.key} moved ${s.px}px by itself at ${s.at} ms (the reader ${s.reader}px, the app ${s.app}px) after ${s.after}\n  before: ${s.was}\n  after: ${s.now}${s.log && `\nms by ms until then:\n${s.log}`}`);
  for (const line of told) console.log(line);
  // First, since it is also why a message above the reader would grow.
  assert.deepEqual(r.unshown, [], 'every picture could be shown');
  failed = off.length + r.strays.length;
  assert.equal(failed, 0, `the message being read moved by itself in ${r.strays.length} frames and after ${off.length} glides`);
  assert.deepEqual(r.broke, [], 'everything could be sent');
  assert.ok(r.frames > FRAMES, `this Mac drew enough frames to tell (${r.frames})`);
  assert.ok(grew.every((n) => n >= GROWS), `the chat grew above the reader often enough to tell, in every round (${grew.join(', ')} times)`);
  for (const kind of ['answer', 'picture']) assert.ok(r.above[kind] >= LANDS && r.arrived[kind] - r.above[kind] >= LANDS, `${kind}s landed above the reader and below (${r.above[kind] ?? 0} of ${r.arrived[kind]} above)`);
  assert.equal(r.clamped, 0, 'the reader never came to an end of the chat, where a glide stops');
  assert.deepEqual(r.blind, [], 'every frame had a message to follow');
  assert.ok(!r.missing.length && Object.keys(r.arrived).length === 9, `every kind arrived and was drawn (not ${r.missing.join(', ')})`);
  await page.js('void check.jump()');
  let caught = [];
  for (let tries = 0; tries < 25 && caught.length < 2; tries++) {
    await sleep(200);
    caught = JSON.parse(await page.js('check.result()')).strays.map((s) => s.px);
  }
  assert.deepEqual(caught, [-20, 20], 'a jump that lasts one frame is caught');
} finally {
  page.close();
}
console.log('ok');
