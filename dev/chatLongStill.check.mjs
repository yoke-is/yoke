// python3 scripts/check-ui.py --timeout 240 -- node dev/chatLongStill.check.mjs
// The message being read never moves by itself. In this Mac's own WebKit (dev/webkitHost.swift;
// macOS only), a reader glides up and down a long chat, stopping to read, while everything a busy
// project sends arrives: answers and progress notes above them and below, messages, pictures,
// status lines, notices, a reviewer's edits, redraws, and a page that freezes. It fails if
//  - in any frame, the chat grew above the message being read by more than 1 px that the app didn't
//    make up for in the same frame, or
//  - the reader wasn't scrolled by all of a glide's own steps, within 1 px, by the end of the next
//    one, or
//  - after any glide, what the app's corrections left over adds up to more than their rounding
//    (ROUNDING_PX).
// The message being read is the first whole one in the upper half of the view, or the one that
// fills it: the one the chat holds. TRACE=1 prints each frame it moved in and what had just arrived.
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
function inPage(ID, TURNS, WAITING_AFTER) {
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
    `Answer ${i}. ${words(1 + (i % 3))}`,
    ...(i % 5 === 2 ? [`![Picture ${i}](${picture(120 + (i % 4) * 60)})`] : []),
    `- First point of ${i}\n- Second point of ${i}`,
    words(1 + (i % 4)),
    ...(i % 3 === 0 ? [`\`\`\`\n${Array.from({ length: 2 + (i % 5) }, (_, n) => `line ${n} of answer ${i}`).join('\n')}\n\`\`\``] : []),
  ].join('\n\n');
  const BOTS = [100, 104, 108, 112, 128, 132];
  const shownFirst = (i) => i % 3 === 1;
  localStorage.setItem(`yoke-mock-thread-${ID}`, JSON.stringify(Array.from({ length: TURNS }, (_, i) => [
    { type: 'sent', id: `q${i}`, at: 1_000 + i * 10, to: ID, label: 'Concierge', text: `Question ${i}` },
    { type: 'reply', id: `q${i}`, at: 1_001 + i * 10, file: `q${i}.md`, seq: null, is_final: true, text: `${shownFirst(i) ? '_Shown before review._\n\n' : ''}${reply(i)}` },
    ...(WAITING_AFTER.includes(i) ? [{ type: 'sent', id: `w${i}`, at: Date.now() - 3_600_000 + i, to: ID, label: 'Concierge', text: `Still waiting on ${i}` }] : []),
    // Exchanges with another chat's agent, which status notes join later.
    ...(BOTS.includes(i) ? [{ type: 'bot', id: `bot${i}`, at: 1_002 + i * 10, alias: 'helper', role: 'me', from: 'me', text: `@helper look at ${i}` }] : []),
  ]).flat()));

  // The 15 s poll that brings what agents and people send comes every 300 ms.
  const every = window.setInterval.bind(window);
  window.setInterval = (f, ms, ...rest) => every(f, ms === 15_000 ? 300 : ms, ...rest);

  // What the app moves the chat by, whichever way it does.
  const thread = () => document.querySelector('.thread');
  const top = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
  let mine = false;
  let appMoved = 0;
  const counted = (el, move) => {
    if (mine || !(el instanceof Element) || !el.closest('.thread')) return move();
    const t = el.closest('.thread');
    const from = top.get.call(t);
    const value = move();
    appMoved += top.get.call(t) - from;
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
  const frame = () => {
    const t = thread();
    const at = places(t);
    const scrollTop = top.get.call(t);
    if (was) {
      frames++;
      const reader = appMoved - (scrollTop - was.scrollTop);
      scrolled += reader;
      const key = reading(was.at, reader, t.clientHeight);
      const from = was.at.get(key);
      // As the chat does: a message that got another identity is found by its place in its turn.
      const to = from && (at.get(key) ?? [...at.values()].find((m) => m.msg === from.msg));
      if (!to) blind.push(`${key} after ${recent.slice(-4).join(', ')}`);
      else {
        const stray = to.top - from.top - reader;
        left += stray;
        if (Math.abs(appMoved) >= 1) grewAbove++;
        if (Math.abs(stray) > 1) strays.push({ at: Math.round(performance.now()), key, px: Math.round(stray * 10) / 10, reader: Math.round(reader), app: Math.round(appMoved), after: recent.slice(-4).join(', ') });
      }
    }
    if (scrollTop <= 0 || scrollTop >= t.scrollHeight - t.clientHeight - 1) clamped++;
    appMoved = 0;
    was = { at, scrollTop };
    requestAnimationFrame(frame);
  };

  let app;
  window.check = {
    ready: () => {
      if (!document.querySelector('html[data-mock-ready]') || !thread()?.querySelector(`[data-msg="q${TURNS - 1}#0"]`)) return false;
      if (app === undefined) { app = null; void Promise.all(['app'].map((f) => import(`${location.origin}/src/${f}.ts`))).then((m) => { app = m; }, (e) => { app = undefined; window.check.why = String(e); }); }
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
      setTimeout(() => requestAnimationFrame(frame), 500);
      return document.visibilityState;
    },
    /** Everything a busy project sends, one kind after another, until `stop`. */
    busy: () => {
      const [{ call, render, showNotice, state }] = app;
      const record = (event) => void call('chat_record', { id: ID, event: { at: Date.now(), ...event } });
      const waiting = WAITING_AFTER.map((i) => `w${i}`);
      const edits = Array.from({ length: TURNS }, (_, i) => i).filter((i) => i >= WAITING_AFTER[0] && shownFirst(i));
      let n = 0;
      // Each kind takes the next of what it changes from above the reader, then from below, in turn.
      const taken = {};
      const take = (kind, from) => {
        const id = (taken[kind] = (taken[kind] ?? 0) + 1) % 2 ? from.shift() : from.pop();
        const m = id !== undefined && thread().querySelector(`[data-msg^="${typeof id === 'number' ? `q${id}` : id}#"], [data-msg="${id}"]`);
        if (m && m.getBoundingClientRect().bottom < thread().getBoundingClientRect().top) above[kind] = (above[kind] ?? 0) + 1;
        return id;
      };
      const answer = (kind, extra) => { const w = take(kind, waiting); if (w) record({ type: 'reply', id: w, file: `${w}.md`, seq: null, is_final: true, text: `The answer to ${w}.${extra}\n\n${words(3 + (n % 4))}` }); return !!w; };
      const kinds = {
        status: () => { const agents = state.status.get(ID)?.agents ?? []; const a = agents[n % Math.max(1, agents.length)]; if (!a) return false; a.state = a.state === 'busy' ? 'idle' : 'busy'; render(); return true; },
        progress: () => { const w = waiting[(n * 7) % waiting.length]; if (!w) return false; record({ type: 'reply', id: w, file: `${w}.${n}.md`, seq: n, is_final: false, text: `Working on it, step ${n}. ${words(1 + (n % 3))}` }); return true; },
        answer: () => answer('answer', ''),
        message: () => { record({ type: 'posted', id: `post${n}`, file: `post${n}.md`, text: `A message while you read, number ${n}. ${words(1 + (n % 3))}` }); return true; },
        notice: () => { showNotice(state.notice ? null : `Yoke couldn't reach the relay. ${words(1 + (n % 3))}`); return true; },
        picture: () => answer('picture', `\n\n![Picture](${picture(200)})`),
        edit: () => { const i = take('edit', edits); if (i === undefined) return false; record({ type: 'reply', id: `q${i}`, file: `q${i}.edit.md`, seq: null, is_final: true, text: `_Reviewer edit: too long_\n\nAnswer ${i}, shorter.\n\n<!-- yoke:reviews q${i}.md -->` }); return true; },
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
        setTimeout(next, 90 + (n * 53) % 140);
      };
      next();
    },
    stop: () => { window.check.stopped = true; },
    /** So far: how far the reader scrolled, what the app's corrections left over, and how many there were. */
    sums: () => JSON.stringify({ scrolled, left, grew: grewAbove }),
    result: () => JSON.stringify({ frames, grewAbove, clamped, blind, strays, arrived, above, broke, notes: thread().textContent.includes('stopped listening'), shorter: (thread().textContent.match(/, shorter\./g) ?? []).length }),
  };
}

const open = host(`(${inPage})(${JSON.stringify(ID)}, ${TURNS}, ${JSON.stringify(WAITING_AFTER)});`, 'silent&signedin=1&update=none&slowimages=400');
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** A flick: quick at first, then slower and slower, as a trackpad's own glide is. */
const flick = (first, steps) => Array.from({ length: steps }, (_, i) => Math.max(1, Math.round(first * (1 - i / steps) ** 2)) );
const up = (steps) => steps;
const down = (steps) => steps.map((px) => -px);
/** Up and down by the same in all, so the reader stays among what arrives. */
const GLIDES = [up(flick(60, 40)), down(flick(40, 30)), up(Array(24).fill(12)), down(flick(70, 45)), up(flick(30, 60)), down(Array(30).fill(9)), up(flick(80, 20)), down(flick(50, 40))];
const ROUNDS = 2;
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
  await page.js('check.busy()');
  const off = [];
  const grew = [];
  let worst = 0;
  // On a Mac busy with other work, WebKit can scroll by a whole glide on screen and tell the page
  // only when the next one starts. So the page may not have heard of the latest glide yet, but it
  // has heard of every one before.
  const start = JSON.parse(await page.js('check.sums()')).scrolled;
  let sentInAll = 0;
  const unheard = (now) => sentInAll - (now.scrolled - start);
  let lost = false;
  for (let i = 0; i < GLIDES.length * ROUNDS; i++) {
    // Every other glide starts as a redraw goes on the page, which it does a moment after it is made.
    if (i % 2) { await page.said(); await sleep(40 + (i * 11) % 50); }
    const before = JSON.parse(await page.js('check.sums()'));
    const sent = await page.glide(GLIDES[i % GLIDES.length]);
    // Different each time, so the next glide starts at every point of a redraw.
    await sleep(700 + (i * 37) % 200);
    const now = JSON.parse(await page.js('check.sums()'));
    if ((i + 1) % GLIDES.length === 0) grew.push(now.grew - grew.reduce((sum, n) => sum + n, 0));
    const left = now.left - before.left;
    worst = Math.max(worst, Math.abs(left));
    sentInAll += sent;
    const px = unheard(now);
    if (!lost && Math.abs(px) > 1 && (px * sent < 0 || Math.abs(px) > Math.abs(sent) + 1)) {
      lost = true;
      off.push(`by glide ${i + 1}, ${px.toFixed(1)}px of the glides before it never scrolled the reader`);
    }
    if (Math.abs(left) > ROUNDING_PX) off.push(`glide ${i + 1}: the app's corrections left the message ${left.toFixed(1)}px from its place`);
  }
  await page.js('check.stop()');
  await sleep(1500);
  let px = unheard(JSON.parse(await page.js('check.sums()')));
  // Another scroll, there and back, brings the page any steps it hasn't heard of.
  for (let tries = 0; Math.abs(px) > 1 && tries < 5; tries++) {
    await page.glide([4, -4]);
    await sleep(1500);
    px = unheard(JSON.parse(await page.js('check.sums()')));
  }
  if (!lost && Math.abs(px) > 1) off.push(`${px.toFixed(1)}px of the last glide never scrolled the reader`);
  const r = JSON.parse(await page.js('check.result()'));
  console.log(`${r.frames} frames, ${GLIDES.length * ROUNDS} glides, the app made up for growth above in ${grew.join(' and ')} frames of its two rounds; arrived: ${Object.entries(r.arrived).map(([k, n]) => `${n} ${k}${r.above[k] ? ` (${r.above[k]} above)` : ''}`).join(', ')}; drawn: ${r.shorter} edits, notes ${r.notes}; at an end in ${r.clamped} frames, no message followed in ${r.blind.length}; at most ${worst.toFixed(1)}px of rounding in a glide`);
  for (const line of off) console.log(`FAIL ${line}`);
  for (const s of r.strays.slice(0, process.env.TRACE ? 99 : 5)) console.log(`FAIL ${s.key} moved ${s.px}px by itself at ${s.at} ms (the reader ${s.reader}px, the app ${s.app}px) after ${s.after}`);
  failed = off.length + r.strays.length;
  assert.equal(failed, 0, `the message being read moved by itself in ${r.strays.length} frames and after ${off.length} glides`);
  assert.deepEqual(r.broke, [], 'everything could be sent');
  assert.ok(r.frames > 500, `this Mac drew enough frames to tell (${r.frames})`);
  assert.ok(grew.every((n) => n >= 8), `the chat grew above the reader often enough to tell, in every round (${grew.join(', ')} times)`);
  for (const kind of ['answer', 'picture', 'edit']) assert.ok(r.above[kind] >= 5 && r.arrived[kind] - r.above[kind] >= 5, `${kind}s landed above the reader and below (${r.above[kind] ?? 0} of ${r.arrived[kind]} above)`);
  assert.equal(r.clamped, 0, 'the reader never came to an end of the chat, where a glide stops');
  assert.deepEqual(r.blind, [], 'every frame had a message to follow');
  assert.ok(r.shorter > 0 && r.notes && Object.keys(r.arrived).length === 10, 'every kind arrived');
} finally {
  page.close();
}
console.log('ok');
