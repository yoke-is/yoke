// Headless check that the message a reader is reading never moves under their eye while a busy
// chat changes around it. The thread is long: replies of many paragraphs, lists, code and
// pictures. While the reader scrolls up in trackpad-like flicks with pauses to read, everything
// arrives at once, as on a busy project: agents' status lines change several times a second,
// progress notes stream into a turn, people post, replies land, and a picture above the reader
// loads late. Every painted frame records the message under the middle of the view and where it
// sits; between two frames it may move only by the reader's own wheel steps, within 1 px.
//
// It also records every scroll-position write the app makes on the thread while the reader is
// scrolling, with its caller. In WebKit any such write ends a trackpad glide, and when the page was
// busy redrawing it puts the view back where the page last saw it (see docs/chat-scroll.md), so
// the check allows none. With TRACE=1 it prints the trace: each write and its caller, each redraw
// of the thread (how many messages it replaced, and whether the one being read was among them),
// and each height change above the reader.
// Runs in WebKit, then Chromium.
//   python3 scripts/check-ui.py --timeout 600 [--base v0.1.29] -- node dev/chatReadStill.check.mjs [OUT_DIR]
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';

const ID = '01SEEDLOCAL';
/** The turn after which a waiting turn sits, well above where the reader starts. */
const ABOVE = 125;
const out = process.argv[2] ?? null;
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const trace = process.env.TRACE === '1';
const failures = [];

/** A solid PNG of the given size, so a picture takes real room once it loads. */
function png(width, height) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x9a)]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}
const PICTURE = `data:image/png;base64,${png(480, 240)}`;

/** A long reply: paragraphs, a list, code, and every seventh one a picture. */
function longReply(i) {
  const para = (n) => `Answer ${i}, paragraph ${n}. ${'The relay keeps what the room was sent for a day, then lets it go; a guest away longer reads the rest from the host. '.repeat(1 + (i % 3))}`;
  return [
    para(1),
    ...(i % 7 === 3 && !process.env.NOPIC ? [`![Picture ${i}](${PICTURE})`] : []),
    `- First point of ${i}\n- Second point of ${i}\n- Third point of ${i}`,
    para(2),
    '```\n' + Array.from({ length: 4 + (i % 5) }, (_, n) => `line ${n} of answer ${i}`).join('\n') + '\n```',
    para(3),
  ].join('\n\n');
}

async function seed(page) {
  const events = [
    ...Array.from({ length: 150 }, (_, i) => [
      { type: 'sent', id: `q${i}`, at: 1_000 + i * 10, to: ID, label: 'Concierge', text: `Question ${i}: ${'what happens to the frames? '.repeat(1 + (i % 4))}` },
      { type: 'reply', id: `q${i}`, at: 1_001 + i * 10, file: `q${i}.md`, seq: null, is_final: true, text: longReply(i) },
      // A turn still being worked on, above where the reader reads: its progress notes grow it.
      ...(i === ABOVE ? [{ type: 'sent', id: 'w1', at: 1_002 + i * 10, to: ID, label: 'Concierge', text: 'Still waiting on this one' }] : []),
    ]).flat(),
    { type: 'sent', id: 'w2', at: 3_001, to: ID, label: 'Concierge', text: 'And this one' },
  ];
  await page.addInitScript(([key, events]) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem(key, JSON.stringify(events.map((e) => (e.id === 'w2' ? { ...e, at: Date.now() } : e))));
  }, [`yoke-mock-thread-${ID}`, events]);
}

/** Every write to the thread's scroll position, and the caller that made it. The check's own
 *  setup writes are made with `__harness` set and aren't counted. */
function instrument() {
  const log = (window.__writes = []);
  const caller = () => (new Error().stack ?? '').split('\n').slice(2, 6).map((l) => l.trim().replace(/\?[^:)]*/g, '').replace(/^.*\/src\//, 'src/').replace(/^at /, '')).join(' < ');
  const mine = (el) => el instanceof Element && el.classList?.contains('thread') && !window.__harness;
  const top = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
  Object.defineProperty(Element.prototype, 'scrollTop', {
    configurable: true,
    get: top.get,
    set(v) { if (mine(this)) log.push({ at: performance.now(), how: 'scrollTop=', from: top.get.call(this), to: v, by: caller() }); top.set.call(this, v); },
  });
  for (const name of ['scrollTo', 'scrollBy', 'scroll']) {
    const was = Element.prototype[name];
    Element.prototype[name] = function (...a) { if (mine(this)) log.push({ at: performance.now(), how: `${name}()`, from: this.scrollTop, to: JSON.stringify(a), by: caller() }); return was.apply(this, a); };
  }
  const focus = HTMLElement.prototype.focus;
  HTMLElement.prototype.focus = function (...a) { const t = this.closest?.('.thread'); if (t && !window.__harness && !a[0]?.preventScroll) log.push({ at: performance.now(), how: 'focus()', from: t.scrollTop, to: this.className || this.tagName, by: caller() }); return focus.apply(this, a); };
  const into = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function (...a) { const t = this.closest?.('.thread'); if (t && !window.__harness) log.push({ at: performance.now(), how: 'scrollIntoView()', from: t.scrollTop, to: JSON.stringify(a), by: caller() }); return into.apply(this, a); };
}

/** Each painted frame: the message under the middle of the view, where its top sits, whether it is
 *  the same element as the frame before, and the wheel steps since. Each redraw of the thread: how
 *  many messages it took off and put on, and whether the one being read was taken off. */
const watch = () => {
  const t = document.querySelector('.thread');
  const frames = (window.__frames = []);
  const redraws = (window.__redraws = []);
  let wheel = 0;
  let reading = null;
  window.__wheelAt = [];
  window.addEventListener('wheel', (e) => { wheel += e.deltaY; window.__wheelAt.push(performance.now()); }, { capture: true, passive: true });
  const key = (m) => m.dataset.anchor ?? m.dataset.msg;
  const under = () => {
    const box = t.getBoundingClientRect();
    const mid = box.top + box.height / 2;
    let found = null;
    for (const m of t.querySelectorAll('[data-msg]')) {
      if (m.closest('.chat-fold:not([open])')) continue;
      const r = m.getBoundingClientRect();
      if (r.top <= mid && r.bottom > mid) found = m;
    }
    return found;
  };
  new MutationObserver((records) => {
    let off = 0, on = 0, lost = false;
    for (const r of records) {
      for (const n of r.removedNodes) if (n instanceof Element) { const ms = [...(n.matches('[data-msg]') ? [n] : []), ...n.querySelectorAll('[data-msg]')]; off += ms.length; if (reading && (n === reading || n.contains(reading))) lost = true; }
      for (const n of r.addedNodes) if (n instanceof Element) on += (n.matches('[data-msg]') ? 1 : 0) + n.querySelectorAll('[data-msg]').length;
    }
    if (off || on) redraws.push({ at: performance.now(), off, on, lost });
    if ((off || on) && window.__syncAfter) { window.__harness = true; const v = t.scrollTop; t.scrollTop = v + 1; t.scrollTop = v; window.__harness = false; }
  }).observe(t, { childList: true, subtree: true });
  // The thread itself taken off the page (and put back): a box off the page loses its scroll.
  new MutationObserver((records) => {
    for (const r of records) for (const n of r.removedNodes) if (n instanceof Element && (n === t || n.contains(t))) redraws.push({ at: performance.now(), off: 0, on: 0, lost: false, detached: n.tagName.toLowerCase() + (n.className ? '.' + String(n.className).split(' ')[0] : ''), by: (new Error().stack ?? '').split('\n').slice(1, 3).join(' < ') });
  }).observe(document.body, { childList: true, subtree: true });
  new ResizeObserver((es) => { for (const e of es) redraws.push({ at: performance.now(), off: 0, on: 0, lost: false, resized: `${Math.round(e.contentRect.width)}x${Math.round(e.contentRect.height)}` }); }).observe(t);
  const ring = [];
  const desc = (n) => n instanceof Element ? `${n.tagName.toLowerCase()}${n.className && typeof n.className === 'string' ? '.' + n.className.trim().split(/\s+/).slice(0, 2).join('.') : ''}` : n.nodeName;
  new MutationObserver((rs) => { const now = performance.now(); for (const r of rs) ring.push({ at: now, what: `${r.type} ${desc(r.target)}${r.attributeName ? ' @' + r.attributeName + '=' + String(r.target.getAttribute?.(r.attributeName)).slice(0, 40) : ''}${r.addedNodes.length ? ' +' + [...r.addedNodes].map(desc).slice(0, 3).join(',') : ''}${r.removedNodes.length ? ' -' + [...r.removedNodes].map(desc).slice(0, 3).join(',') : ''}` }); while (ring.length > 3000) ring.shift(); }).observe(document.documentElement, { childList: true, subtree: true, attributes: true });
  window.__dumps = [];
  document.addEventListener('focusin', (e) => ring.push({ at: performance.now(), what: `focusin ${desc(e.target)} ${e.target.closest?.('.thread') ? '(in the thread)' : ''}` }), true);
  for (const ev of ['selectionchange', 'pointerover', 'pointerdown', 'keydown']) document.addEventListener(ev, (e) => ring.push({ at: performance.now(), what: `${ev} ${desc(e.target)}` }), true);
  // Between every two tasks, note when the scroll position changed and what the page looked like.
  {
    const ch = new MessageChannel();
    let seen = t.scrollTop;
    ch.port1.onmessage = () => {
      const now = t.scrollTop;
      if (Math.abs(now - seen) > 150) ring.push({ at: performance.now(), what: `*** scrollTop ${Math.round(seen)} -> ${Math.round(now)} between tasks (scrollHeight ${t.scrollHeight}, clientHeight ${t.clientHeight}, connected ${t.isConnected})` });
      seen = now;
      setTimeout(() => ch.port2.postMessage(0), 0);
    };
    ch.port2.postMessage(0);
    const raf = () => { ring.push({ at: performance.now(), what: '(frame)' }); requestAnimationFrame(raf); };
    requestAnimationFrame(raf);
  }
  const scrolls = (window.__scrolls = []);
  t.addEventListener('scroll', () => { const prev = scrolls.at(-1)?.top ?? t.scrollTop; if (Math.abs(prev - t.scrollTop) > 150) { const now = performance.now(); const ptr = window.__ptr ?? [0, 0]; const under = document.elementFromPoint(ptr[0], ptr[1]); const rl = document.querySelector('.rail-line')?.getBoundingClientRect(); ring.push({ at: now, what: `under the pointer ${desc(under)} (${under?.closest('.rail-line') ? 'rail' : under?.closest('.thread') ? 'thread' : 'other'}); rail ${rl ? [rl.left, rl.top, rl.width, rl.height].map(Math.round).join(',') : '-'}; pointer ${ptr}` }); window.__dumps.push({ at: now, lines: ring.filter((r) => r.at > now - 400 && !/\.thread .*\+(div|p|li|span|ul|pre|code)/.test(r.what)).map((r) => `${Math.round(r.at)} ${r.what}`).filter((l, i, a) => !(l.endsWith('(frame)') && a[i + 1]?.endsWith('(frame)'))).slice(-50) }); } });
  t.addEventListener('scroll', () => scrolls.push({ at: performance.now(), top: t.scrollTop, height: t.scrollHeight, active: document.activeElement?.className || document.activeElement?.tagName }));
  // The message the reader's eye is on, by id, followed through redraws that replace it and out of
  // view: where it is on screen should change only by what the wheel moved. The drift from that is
  // summed while the wheel moves and judged once it has been still for 100 ms; after 300 ms still,
  // the eye settles on whatever message is under it then.
  let anchor = null;
  let lastTop = null;
  let lastAbove = null;
  let lastScroll = null;
  let drift = 0;
  let lastMsg = null;
  let lastMsgTop = null;
  let pending = 0;
  let pendingAt = -1e9;
  let lastWheel = -1e9;
  // The eye is on the innermost element under the middle of the view, named by its message's key
  // and its path of child indexes inside it, so a redraw that replaces the message finds it again.
  const findMsg = (k) => t.querySelector(`[data-msg="${CSS.escape(k)}"]`) ?? t.querySelector(`[data-anchor="${CSS.escape(k)}"]`);
  const find = (a) => {
    const [k, path] = a.split('|@');
    let e = findMsg(k);
    for (const i of path ? path.split('.').map(Number) : []) e = e?.children[i];
    return e ?? null;
  };
  const eyeKey = (m) => {
    const box = t.getBoundingClientRect();
    const col = t.firstElementChild.getBoundingClientRect();
    let e = document.elementFromPoint(col.left + Math.min(40, col.width / 4), box.top + box.height / 2);
    if (!e || !m.contains(e) || e === m) return `${key(m)}|@`;
    const path = [];
    for (; e !== m; e = e.parentElement) path.unshift([...e.parentElement.children].indexOf(e));
    return `${key(m)}|@${path.join('.')}`;
  };
  const frame = () => {
    const box = t.getBoundingClientRect();
    const now = performance.now();
    if (wheel) lastWheel = now;
    const still = now - lastWheel;
    const eyeMsg = anchor ? findMsg(anchor.split('|@')[0]) : null;
    // A redraw that replaced the eye's message, or the element in it under the eye, can lay it out
    // differently inside: that frame is measured by the message's own top, and the eye is found
    // again in the new one.
    const at = anchor ? find(anchor) : null;
    const swapped = !!eyeMsg && !!lastMsg && (eyeMsg !== lastMsg || (!!reading && at !== reading));
    const m = swapped ? eyeMsg : at;
    const top = m ? m.getBoundingClientRect().top - box.top : null;
    if (swapped) lastTop = lastMsgTop;
    const f = { at: now, key: anchor, top, above: top === null ? null : top + t.scrollTop, scrollTop: t.scrollTop, wheel, replaced: !!m && !!reading && m !== reading };
    const atEdge = t.scrollTop <= 0 || t.scrollTop >= t.scrollHeight - t.clientHeight - 1;
    if (anchor && lastTop !== null) {
      if (top === null) { f.moved = Infinity; f.lostSight = true; anchor = null; drift = 0; }
      // A wheel step can move the view a frame after its event (Chromium), or never (WebKit can drop
      // a step that arrives during a long redraw): a step that moved nothing waits up to 100 ms for
      // its movement, then is dropped.
      else if (!(atEdge && wheel)) {
        const moved = top - lastTop;
        if (Math.abs(moved) < 0.5 && wheel) { pending += wheel; pendingAt = now; }
        else {
          if (now - pendingAt > 100) pending = 0;
          drift += moved + wheel + pending;
          pending = 0;
          f.grewAbove = f.above - lastAbove;
        }
      }
    }
    if (anchor && still > 100 && Math.abs(drift) > 1) { f.moved = drift; drift = 0; }
    if (still > 100) drift = 0;
    // The eye settles on what is under it once the wheel has rested.
    if (!anchor || still > 300) { const u = under(); if (u) anchor = eyeKey(u); }
    if (swapped && anchor) { const u = under(); if (u) anchor = eyeKey(u); }
    const n = anchor ? find(anchor) : null;
    lastTop = n ? n.getBoundingClientRect().top - box.top : null;
    lastMsg = anchor ? findMsg(anchor.split('|@')[0]) : null;
    lastMsgTop = lastMsg ? lastMsg.getBoundingClientRect().top - box.top : null;
    lastAbove = lastTop === null ? null : lastTop + t.scrollTop;
    f.jump = lastScroll === null ? 0 : f.scrollTop - lastScroll;
    lastScroll = f.scrollTop;
    frames.push(f);
    reading = n;
    wheel = 0;
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
};

/** Everything a busy project sends, all at once, for `ms`: in the page. */
const busy = async ([id, ms, answer]) => {
  const { call, state, render } = await import('/src/app.ts');
  const stop = performance.now() + ms;
  const agents = () => state.status.get(id)?.agents ?? [];
  const timers = [];
  const every = (gap, f) => { const run = () => { if (performance.now() > stop) return; f(); timers.push(setTimeout(run, gap)); }; timers.push(setTimeout(run, gap)); };
  let n = 0;
  // Status lines: an agent goes busy, idle, busy.
  every(220, () => { const a = agents()[n++ % Math.max(1, agents().length)]; if (a) { a.state = a.state === 'busy' ? 'idle' : 'busy'; render(); } });
  // Progress notes streaming into a waiting turn.
  let seq = 0;
  every(450, () => { seq++; void call('chat_record', { id, event: { type: 'reply', id: 'w1', at: Date.now(), file: `w1.${seq}.md`, seq, is_final: false, text: `Working on it, step ${seq}. ${'Reading the relay code and the tests around it. '.repeat(seq % 4 + 1)}` } }); });
  // People posting.
  let posts = 0;
  every(1300, () => { posts++; void call('chat_record', { id, event: { type: 'posted', id: `post${posts}`, at: Date.now(), file: `post${posts}.md`, text: `A post while you read, number ${posts}.\n\n${'More of what was said. '.repeat(posts % 5 + 1)}` } }); });
  // A long reply with a picture, and the second waiting turn answered.
  timers.push(setTimeout(() => void call('chat_record', { id, event: { type: 'reply', id: 'w2', at: Date.now(), file: 'w2.md', seq: null, is_final: true, text: answer } }), ms / 2));
  await new Promise((r) => setTimeout(r, ms));
  for (const x of timers) clearTimeout(x);
};

async function run(engine) {
  const name = engine.name();
  const browser = await engine.launch({ headless: true, ...(engine === chromium && process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.setDefaultTimeout(60_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(instrument);
    if (process.env.NOCQ) await page.addInitScript(() => document.addEventListener("DOMContentLoaded", () => { const s = document.createElement("style"); s.textContent = ".window > main.chat { container-type: normal !important; }"; document.head.append(s); }));
    await seed(page);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none&slowimages=1500`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.thread [data-msg="q149#0"]').waitFor({ state: 'attached' });
    await page.waitForTimeout(1500);
    // Start a long way up, still, then watch.
    await page.evaluate(() => { window.__harness = true; const t = document.querySelector('.thread'); t.scrollTop = t.scrollHeight - t.clientHeight - 4000; window.__harness = false; });
    await page.waitForTimeout(800);
    await page.evaluate(watch);
    if (process.env.SYNC) await page.evaluate(() => { window.__syncAfter = true; });
    const box = await page.locator('.thread').boundingBox();
    const px = box.x + box.width * Number(process.env.MOUSE_X ?? 0.5), py = box.y + box.height / 2;
    await page.mouse.move(px, py);
    await page.evaluate((p) => { window.__ptr = p; }, [px, py]);
    if (trace) console.log(`${name}: the pointer is over ${await page.evaluate(([x, y]) => { const e = document.elementFromPoint(x, y); return e ? `${e.tagName.toLowerCase()}.${String(e.className).split(' ')[0]} in ${e.closest('.thread') ? 'the thread' : e.closest('.rail-line') ? 'the rail' : 'something else'}` : 'nothing'; }, [px, py])}`);

    const ACTIVE = 14_000;
    const busyDone = process.env.NOBUSY ? page.waitForTimeout(ACTIVE) : page.evaluate(busy, [ID, ACTIVE, longReply(3)]);
    // The reader: flicks up, pauses to read, a flick down, more reading.
    const began = Date.now();
    let flick = 0;
    while (Date.now() - began < ACTIVE - 1000) {
      const down = flick % 4 === 3;
      for (let i = 0; i < 14; i++) {
        await page.mouse.wheel(0, down ? 30 : -(60 - i * 3));
        await page.waitForTimeout(16);
      }
      flick++;
      await page.waitForTimeout(700 + (flick % 3) * 300);
    }
    await busyDone;
    await page.waitForTimeout(1500);

    const { frames, redraws, writes, scrolls, dumps } = await page.evaluate(() => ({ frames: window.__frames, redraws: window.__redraws, scrolls: window.__scrolls, dumps: window.__dumps, writes: window.__writes.filter((w) => w.at >= window.__frames[0].at && window.__wheelAt.some((at) => w.at - at >= 0 && w.at - at < 250)) }));
    const moves = frames.filter((f) => f.moved !== undefined && Math.abs(f.moved) > 1);
    const replacedWhileRead = redraws.filter((r) => r.lost).length;
    const drawn = redraws.filter((r) => r.off || r.on);
    const gaps = frames.slice(1).map((f, i) => f.at - frames[i].at);
    const longest = Math.round(Math.max(...gaps));
    const grew = frames.filter((f) => f.grewAbove !== undefined && Math.abs(f.grewAbove) > 0.5);
    console.log(`${name}: ${frames.length} frames, ${drawn.length} redraws of the thread (${replacedWhileRead} replaced the message being read; ${redraws.reduce((n, r) => n + r.off, 0)} messages taken off in all), ${grew.length} frames where what is above the reader changed height, ${writes.length} scroll writes by the app while the reader scrolled, ${moves.length} frames where the message being read moved; longest gap between frames ${longest}ms; scrollTop ${Math.round(frames[0].scrollTop)} -> ${Math.round(frames.at(-1).scrollTop)}`);
    if (trace) {
      for (const w of writes) console.log(`  write ${Math.round(w.at)}ms ${w.how} ${Math.round(w.from)} -> ${typeof w.to === 'number' ? Math.round(w.to) : w.to}  by ${w.by}`);
      for (const [i, e] of scrolls.entries()) if (i && Math.abs(e.top - scrolls[i - 1].top) > 150) console.log(`  scroll event ${Math.round(e.at)}ms ${Math.round(scrolls[i - 1].top)} -> ${Math.round(e.top)} (scrollHeight ${scrolls[i - 1].height} -> ${e.height}; focus on ${e.active})`);
      for (const d of dumps) { console.log(`  before the jump at ${Math.round(d.at)}ms:`); for (const l of d.lines) console.log(`    ${l}`); }
      for (const r of redraws.filter((r) => r.detached)) console.log(`  detached ${Math.round(r.at)}ms: ${r.detached} taken off the page with the thread in it`);
      for (const r of redraws.filter((r) => r.resized)) console.log(`  resized ${Math.round(r.at)}ms: the thread is ${r.resized}`);
      for (const r of redraws.slice(0, 40)) if (!r.detached && !r.resized) console.log(`  redraw ${Math.round(r.at)}ms off ${r.off} on ${r.on}${r.lost ? ' (replaced the message being read)' : ''}`);
      for (const f of grew.slice(0, 40)) console.log(`  above ${Math.round(f.at)}ms ${f.key}: ${Math.round(f.grewAbove)}px`);
      if (process.env.TRACE_FRAMES) for (const f of frames) console.log(`  frame ${Math.round(f.at)} top=${Math.round(f.scrollTop)} jump=${Math.round(f.jump)} wheel=${f.wheel} key=${f.key} at=${f.top === null ? '-' : Math.round(f.top)}${f.replaced ? ' replaced' : ''}`);
      for (const f of frames.filter((f) => Math.abs(f.jump) > 150 && !f.wheel)) console.log(`  jump ${Math.round(f.at)}ms scrollTop ${Math.round(f.scrollTop - f.jump)} -> ${Math.round(f.scrollTop)} with no wheel step (${f.key})`);
      for (const f of moves.slice(0, 40)) console.log(`  moved ${Math.round(f.at)}ms ${f.key}: ${f.lostSight ? 'out of sight' : f.moved.toFixed(1) + 'px'} (scrollTop ${Math.round(f.scrollTop - f.jump)} -> ${Math.round(f.scrollTop)})`);
    }
    const worst = moves.reduce((w, f) => (Math.abs(f.moved) > Math.abs(w?.moved ?? 0) ? f : w), null);
    if (moves.length) failures.push(`${name}: the message being read moved under the reader ${moves.length} times, worst ${Number.isFinite(worst.moved) ? worst.moved.toFixed(1) + 'px' : 'out of sight'} at ${worst.key}`);
    if (writes.length) failures.push(`${name}: the app wrote the thread's scroll position ${writes.length} times while the reader scrolled (first by ${writes[0].by})`);
    if (frames.filter((f) => f.key).length < frames.length * 0.9) failures.push(`${name}: no message was under the reader's eye in most frames`);
    if (out) await page.locator('.thread-box').screenshot({ path: `${out}/read-still-${name}${tag}.png` });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

for (const engine of (process.env.ENGINE === "webkit" ? [webkit] : process.env.ENGINE === "chromium" ? [chromium] : [webkit, chromium])) await run(engine);
assert.deepEqual(failures, [], failures.join('\n'));
console.log('chat read-still check passed');
