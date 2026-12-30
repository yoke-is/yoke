// python3 scripts/check-ui.py -- node dev/chatArrivalRedraw.check.mjs
// A new message redraws only the parts of the window it changes, at most once a frame, in Chromium
// and WebKit. Two messages come to the project on screen, then two to another project; each time
// every element put into the window is recorded, with the frame it came in.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const HERE = '01SEEDLOCAL';
const ELSEWHERE = '01SEEDREMOTEREPO';

const events = Array.from({ length: 20 }, (_, i) => [
  { type: 'posted', id: `q${i}`, at: 1_001 + i * 10, file: `q${i}.md`, text: `Question ${i}\n\nAnswer ${i}.` },
]).flat();

/** In the page: record two messages in project `id` and what the polls that bring them redraw. */
const arrive = async ({ id, tag }) => {
  const { call, render } = await import('/src/app.ts');
  // The window as it is, so only the arrivals are left to draw. The chat puts its part on the page
  // a moment later, once the reader's scroll position is sure (scrollStill.ts).
  render();
  await new Promise((r) => setTimeout(r, 400));
  const frame = document.querySelector('#app > .window');
  const put = [];
  let n = 0, going = true;
  const draws = {};
  const tick = () => { n++; if (going) requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  // Who asked for each draw, for a failure to name.
  const asked = [];
  window.__renderWhy = () => asked.push(new Error().stack.split('\n').slice(1, 6).map((l) => l.trim().replace(/^at |https?:\/\/[^/]+\/|\?[^:)]*/g, '')).filter((l) => !/render|__renderWhy/.test(l)).slice(0, 2).join(' < '));
  window.__drew = () => { draws[n] = (draws[n] ?? 0) + 1; };
  const name = (e) => (e.matches('nav') ? 'sidebar' : e.matches('main') ? 'main' : e.matches('.panel') ? 'panel' : e.className || e.tagName);
  const seen = new MutationObserver((ms) => { for (const m of ms) for (const e of m.addedNodes) if (e instanceof Element) put.push(name(e)); });
  seen.observe(frame, { childList: true });
  const main = document.querySelector('main');
  // Elements the redraws put anywhere in the thread.
  let inThread = 0;
  const within = new MutationObserver((ms) => { for (const m of ms) inThread += [...m.addedNodes].filter((e) => e instanceof Element).length; });
  within.observe(main.querySelector('.thread'), { childList: true, subtree: true });
  // Each draw of the chat makes its details box anew, and keeps the one on the page only while the two
  // are the same. Marked, it never is, so it goes with the next draw, even one that changes nothing else.
  const mark = main.querySelector('.thread .facts-box');
  mark.dataset.mark = '';
  const text = (k) => `Arrived ${tag} ${k}.`;
  for (const k of [1, 2]) void call('chat_record', { id, event: { type: 'posted', id: `${tag}${k}`, at: Date.now(), file: `${tag}${k}.md`, text: text(k) } });
  // Past the next poll and the batch its redraw waits for.
  await new Promise((r) => setTimeout(r, 1800));
  going = false;
  seen.disconnect();
  within.disconnect();
  delete window.__drew;
  delete window.__renderWhy;
  return { asked, chatDrawn: !mark.isConnected, put: [...new Set(put)].sort(), draws: Object.values(draws), inThread, sameMain: main === document.querySelector('main'), shown: document.querySelectorAll(`.thread [data-msg^="${tag}"]`).length };
};

async function run(engine) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    // The 15 s thread poll comes every 700 ms, and so do the 5 s reads, whose first answers redraw
    // before anything is measured. The 20 s status refresh, which redraws for its own reasons,
    // doesn't come at all.
    await page.addInitScript(([key, events]) => {
      localStorage.setItem(key, JSON.stringify(events));
      const every = window.setInterval.bind(window);
      window.setInterval = (f, ms, ...rest) => every(f, ms === 15_000 || ms === 5_000 ? 700 : ms === 20_000 ? 1e9 : ms, ...rest);
    }, [`yoke-mock-thread-${HERE}`, events]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&calm&signedin=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.thread .msg').first().waitFor({ state: 'attached' });
    await page.waitForTimeout(3000);
    // The first message sets off reads that are made once; what they redraw isn't the message's.
    await page.evaluate(arrive, { id: HERE, tag: 'first' });
    const here = await page.evaluate(arrive, { id: HERE, tag: 'near' });
    const elsewhere = await page.evaluate(arrive, { id: ELSEWHERE, tag: 'far' });
    const name = engine.name();
    console.log(`${name}: in the project on screen, ${JSON.stringify(here)}`);
    console.log(`${name}: in another project, ${JSON.stringify(elsewhere)}`);
    assert.ok(here.shown >= 2, `${name}: both messages show in the thread`);
    assert.ok(here.draws.length && here.draws.every((n) => n === 1), `${name}: drawn once a frame at most`);
    // The chat's own element stays and its thread takes the new messages in.
    assert.deepEqual(here.put, [], `${name}: a message in the chat on screen leaves the panels beside it`);
    assert.ok(elsewhere.draws.length && elsewhere.draws.every((n) => n === 1), `${name}: another project's messages, once a frame at most`);
    assert.deepEqual(elsewhere.put, ['sidebar'], `${name}: another project's message redraws its count in the sidebar alone`);
    assert.ok(elsewhere.sameMain && !elsewhere.chatDrawn && elsewhere.inThread === 0, `${name}: the chat on screen isn't drawn again`);
    // A message here that went to the other project, answered or not, says how it stands there.
    await page.evaluate(([id, to]) => import('/src/app.ts').then(({ call }) => call('chat_record', { id, event: { type: 'sent', id: 'across', at: Date.now(), to, label: 'Concierge', text: 'Over to you.' } })), [HERE, ELSEWHERE]);
    await page.locator('.thread', { hasText: 'Over to you.' }).waitFor();
    await page.evaluate((id) => import('/src/app.ts').then(({ call }) => call('chat_record', { id, event: { type: 'posted', id: 'got', at: Date.now(), file: 'got.md', text: 'Got it.' } })), HERE);
    await page.locator('.thread', { hasText: 'Got it.' }).waitFor();
    // The first reply poll for a message still waiting draws its own project, once: not the arrival's.
    const polled = await page.evaluate(async (id) => {
      const { chat } = await import('/src/chat.ts');
      for (const end = performance.now() + 15_000; !chat.stillAsking.has(id) && performance.now() < end;) await new Promise((r) => setTimeout(r, 50));
      return chat.stillAsking.has(id);
    }, HERE);
    assert.ok(polled, `${name}: the waiting message is polled for its reply`);
    const across = await page.evaluate(arrive, { id: ELSEWHERE, tag: 'answer' });
    console.log(`${name}: in a project a message here went to, ${JSON.stringify(across)}`);
    assert.ok(across.chatDrawn, `${name}: the chat on screen is drawn again for a project one of its messages went to`);
    assert.deepEqual(errors, [], `${name}: no page errors`);
  } finally {
    await browser.close();
  }
}

for (const engine of [chromium, webkit]) await run(engine);
console.log('ok');
