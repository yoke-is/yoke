// python3 scripts/check-ui.py --timeout 240 -- node dev/chatFrozenScroll.check.mjs
// A slow redraw freezes the page, but macOS goes on scrolling it: the page hears where the reader
// went only once it is done. The chat must not then put them back where they were before. Runs in
// this Mac's own WebKit (dev/webkitHost.swift; macOS only), since Playwright's can't scroll a
// frozen page. Each case freezes the page for 1.5 s (those after a quick redraw, not at all), scrolls with trackpad
// steps, and asserts that the message being read moved by exactly what the reader scrolled.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
assert.equal(process.platform, 'darwin', 'This check needs macOS: it runs in the WebKit the Mac app uses.');
const ID = '01SEEDLOCAL';
const TURNS = 150;
const ABOVE = 125;
/** Turns above the reader still waiting for their answer. */
const WAITING = 12;
const FREEZE_MS = 1500;
const STEP_PX = 30;

/** In the page, before the app loads: the thread, a log of the app's scroll writes, and helpers. */
function inPage(ID, TURNS, ABOVE, WAITING) {
  const text = (s, n) => s.repeat(n);
  localStorage.setItem(`yoke-mock-thread-${ID}`, JSON.stringify(Array.from({ length: TURNS }, (_, i) => [
    { type: 'sent', id: `q${i}`, at: 1_000 + i * 10, to: ID, label: 'Concierge', text: `Question ${i}` },
    { type: 'reply', id: `q${i}`, at: 1_001 + i * 10, file: `q${i}.md`, seq: null, is_final: true, text: `Answer ${i}.\n\n${text('A long paragraph of the answer. ', 20)}` },
    ...(i >= ABOVE - WAITING && i < ABOVE ? [{ type: 'sent', id: `w${i}`, at: Date.now() - 3_600_000, to: ID, label: 'Concierge', text: `Still waiting on ${i}` }] : []),
  ]).flat()));
  const thread = () => document.querySelector('.thread');
  const msg = (key) => thread()?.querySelector(`[data-msg="${key}"]`);
  const top = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
  const writes = [];
  let mine = false;
  let read;
  Object.defineProperty(Element.prototype, 'scrollTop', { configurable: true, get: top.get, set(v) {
    if (!mine && this.classList.contains('thread')) writes.push(`${Math.round(top.get.call(this))} -> ${Math.round(v)}`);
    top.set.call(this, v);
  } });
  const by = Element.prototype.scrollBy;
  Element.prototype.scrollBy = function (...a) {
    if (this.classList.contains('thread')) writes.push(`by ${JSON.stringify(a)}`);
    return by.apply(this, a);
  };
  const block = (ms) => {
    webkit.messageHandlers.check.postMessage('frozen');
    for (const from = performance.now(); performance.now() - from < ms;);
  };
  let app;
  window.check = {
    ready: () => {
      if (!document.querySelector('html[data-mock-ready]') || !msg(`q${TURNS - 1}#0`)) return false;
      // A script WebKit was handed has no address of its own to import from.
      if (app === undefined) { app = null; void Promise.all(['app', 'chat'].map((f) => import(`${location.origin}/src/${f}.ts`))).then((m) => { app = m; }, (e) => { app = undefined; window.check.why = String(e); }); }
      return !!app;
    },
    place: (where) => {
      const t = thread();
      mine = true;
      t.scrollTop = where === 'end' ? t.scrollHeight : msg(`w${ABOVE - 1}`).getBoundingClientRect().top - t.getBoundingClientRect().top + t.scrollTop + 3000;
      mine = false;
    },
    /** Follow the message in the middle of the view. */
    follow: () => {
      const b = thread().getBoundingClientRect();
      const mid = b.top + b.height / 2;
      const all = [...thread().querySelectorAll('[data-msg]')];
      const m = all.find((e) => { const r = e.getBoundingClientRect(); return r.top <= mid && r.bottom > mid; }) ?? all.at(-1);
      read = { key: m.dataset.msg, top: m.getBoundingClientRect().top };
      writes.length = 0;
      return document.visibilityState;
    },
    /** What `news` brings is drawn by a redraw that takes `ms`, or, `after` it, by one the page
     *  freezes just behind. */
    draw: (news, ms, after) => {
      const [{ call, render }, { chat }] = app;
      const events = news === 'answers above'
        ? Array.from({ length: WAITING }, (_, n) => `w${ABOVE - WAITING + n}`).map((w) => ({ type: 'reply', id: w, at: Date.now(), file: `${w}.md`, seq: null, is_final: true, text: `The answer to ${w}.\n\n${text('It took a while to find. ', 12)}` }))
        : [{ type: 'sent', id: 'fresh', at: Date.now(), to: ID, label: 'Concierge', text: text('A new message. ', 30) }];
      for (const event of events) void call('chat_record', { id: ID, event });
      chat.threads.set(ID, [...chat.threads.get(ID), ...events]);
      render();
      if (after) setTimeout(() => block(ms), 10);
      else block(ms);
    },
    result: () => {
      const t = thread();
      return JSON.stringify({ moved: Math.round(msg(read.key).getBoundingClientRect().top - read.top), fromEnd: Math.round(t.scrollHeight - t.clientHeight - t.scrollTop), drawn: !!(msg('fresh') ?? msg(`w${ABOVE - 1}#0`)), writes });
    },
  };
}

const dir = mkdtempSync(join(tmpdir(), 'yoke-frozen-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(1));
execFileSync('swiftc', ['-swift-version', '5', '-o', join(dir, 'host'), fileURLToPath(new URL('./webkitHost.swift', import.meta.url))], { stdio: ['ignore', 'inherit', 'inherit'] });
writeFileSync(join(dir, 'page.js'), `(${inPage})(${JSON.stringify(ID)}, ${TURNS}, ${ABOVE}, ${WAITING});`);

/** A page in WebKit: `js` and `glide` answer when done, `frozen` when the page next says it is. */
function open() {
  const host = spawn(join(dir, 'host'), [`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none`, join(dir, 'page.js')], { stdio: ['pipe', 'pipe', 'inherit'] });
  const asked = new Map();
  let heard = () => {};
  let last = 0;
  createInterface({ input: host.stdout }).on('line', (line) => {
    const o = JSON.parse(line);
    if ('said' in o) return heard();
    const { done, fail } = asked.get(o.id);
    if ('error' in o) fail(new Error(o.error)); else done(o.value);
  });
  host.on('exit', (code) => { for (const { fail } of asked.values()) fail(new Error(`The WebKit host ended (${code})`)); });
  const ask = (order) => new Promise((done, fail) => { asked.set(++last, { done, fail }); host.stdin.write(`${JSON.stringify({ id: last, ...order })}\n`); });
  return { js: (js) => ask({ js }), glide: (steps) => ask({ glide: [steps, STEP_PX] }), frozen: () => new Promise((done) => { heard = done; }), close: () => host.stdin.end() };
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const CASES = [
  { name: 'further up, answers land above, scrolled after a quick redraw', from: 'middle', news: 'answers above', steps: 20, freeze: 0 },
  // The redraw is put on the page a moment after it is made: these scrolls start right around then.
  { name: 'further up, answers land above, scrolled 60 ms after a quick redraw', from: 'middle', news: 'answers above', steps: 20, freeze: 0, lag: 60 },
  { name: 'further up, answers land above, scrolled 70 ms after a quick redraw', from: 'middle', news: 'answers above', steps: 20, freeze: 0, lag: 70 },
  { name: 'further up, answers land above, scrolled 80 ms after a quick redraw', from: 'middle', news: 'answers above', steps: 20, freeze: 0, lag: 80 },
  // The first step can come before the end moves for the message (the message being read moves by all
  // of the scroll) or after it (the view ends up all of it from the new end).
  ...[50, 55, 60, 65, 70, 75].map((lag) => ({ name: `at the end, a new message, scrolled up ${lag} ms after a quick redraw`, from: 'end', news: 'a message', steps: 20, freeze: 0, lag, around: true })),
  { name: 'at the end, a new message, scrolled up during the freeze', from: 'end', news: 'a message', steps: 20 },
  { name: 'further up, answers land above, scrolled during the freeze', from: 'middle', news: 'answers above', steps: 20 },
  { name: 'further up, answers land above, already scrolling when it starts', from: 'middle', news: 'answers above', steps: 30, early: true },
  { name: 'at the end, a new message, already scrolling when it starts', from: 'end', news: 'a message', steps: 30, early: true },
  { name: 'further up, answers land above, the page freezes just after the redraw', from: 'middle', news: 'answers above', steps: 20, after: true },
  { name: 'at the end, a new message, not scrolled', from: 'end', news: 'a message', steps: 0 },
];

async function run({ from, news, steps, early, after, freeze = FREEZE_MS, lag = 0 }) {
  const page = open();
  try {
    for (let tries = 0; !(await page.js('window.check?.ready() ?? false')); tries++) {
      assert.ok(tries < 150, `the chat was drawn: ${await page.js('JSON.stringify([location.href, document.readyState, document.querySelectorAll("[data-msg]").length, window.check?.why ?? null])')}`);
      await sleep(200);
    }
    await sleep(1000);
    await page.js(`check.place('${from}')`);
    await sleep(600);
    assert.equal(await page.js('check.follow()'), 'visible', 'the page is drawn as one on screen');
    const frozen = page.frozen();
    const scrolled = early ? page.glide(steps) : null;
    if (early) await sleep(200);
    const drew = page.js(`check.draw('${news}', ${freeze}, ${!!after})`);
    await frozen;
    if (lag) await sleep(lag);
    await (scrolled ?? (steps ? page.glide(steps) : null));
    await drew;
    await sleep(FREEZE_MS + 1200);
    return JSON.parse(await page.js('check.result()'));
  } finally {
    page.close();
  }
}

// Two at a time: each has a window and a process of its own.
const todo = CASES.map((c, i) => [c, i]);
const results = [];
await Promise.all([0, 1].map(async () => { for (let next; (next = todo.shift());) results[next[1]] = await run(next[0]); }));
let failed = 0;
for (const [i, { name, steps, around }] of CASES.entries()) {
  const { moved, fromEnd, drawn, writes } = results[i];
  const want = steps * STEP_PX;
  const kept = around && Math.abs(fromEnd - want) < Math.abs(moved - want) ? fromEnd : moved;
  const ok = drawn && (steps ? Math.abs(kept - want) <= 1 : fromEnd <= 1);
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${steps ? `kept ${kept} of ${want}px` : `${fromEnd}px from the end`}${drawn ? '' : ', what arrived was not drawn'}; app scroll writes: ${writes.join(', ') || 'none'}`);
}
assert.equal(failed, 0, `${failed} of ${CASES.length} cases lost the reader's scroll`);
console.log('ok');
