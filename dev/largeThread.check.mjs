// Speed check on a large thread: the mock opens a chat of tens of thousands of events
// (`?bigthread=N`, held in memory, all questions and answers, the heaviest kind for the chat; it
// has no agent tickets or reports; a message from 5 days back that @-mentions the person is still
// unopened, which must not draw everything since), then the person sends a message, an agent's
// answer arrives, and the person reacts to it and goes to the mention. For each step it records
// the longest stretch the page's main thread was blocked (Chromium's long tasks), and fails when
// one is over the budget: while that stretch runs, the window takes no click, key or scroll.
// Being over budget, and nothing else, gets one second try of every step in a fresh browser, which
// must be within every budget: a slow moment on the machine passes then, a slow change is slow again.
//   python3 scripts/check-ui.py --timeout 300 -- node dev/largeThread.check.mjs [OUT_DIR]
// The budget is 100 ms for every step, the longest block that still feels immediate.
// LARGE_THREAD_OPEN_MS and LARGE_THREAD_ADD_MS set a looser one for opening and for adding a
// message: CI sets them to about twice what main takes on its runners, so a change that makes a
// large thread much slower fails there while the work to bring it under 100 ms is still going on.
// LARGE_THREAD_EVENTS (default 30000) sets the thread's length.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const EVENTS = Number(process.env.LARGE_THREAD_EVENTS ?? 30_000);
const TARGET = 100;
const OPEN_MS = Number(process.env.LARGE_THREAD_OPEN_MS ?? TARGET);
const ADD_MS = Number(process.env.LARGE_THREAD_ADD_MS ?? TARGET);
const out = process.argv[2] ?? null;
if (out) mkdirSync(out, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';
const turns = Math.floor(EVENTS / 4);

/** Every step once in `browser`, with its times. A wrong result or a page error throws. */
async function measure(browser) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  page.setDefaultTimeout(120_000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // Every long task from the page's first script on, with when it started.
  await page.addInitScript(() => {
    window.__long = [];
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) window.__long.push({ start: e.startTime, ms: e.duration });
    }).observe({ type: 'longtask', buffered: true });
  });
  /** Wait until the page has run no long task for `quiet` ms, counted from now at the earliest (so
   *  work a step sets off after its element shows is still waited for), then return the longest
   *  since `from`. */
  const longestSince = async (from, quiet = 1_500) => {
    const calledAt = await now();
    await page.waitForFunction(([calledAt, quiet]) => {
      const last = window.__long.at(-1);
      return performance.now() - Math.max(calledAt, last ? last.start + last.ms : 0) > quiet;
    }, [calledAt, quiet], { polling: 100 });
    return page.evaluate((from) => {
      const mine = window.__long.filter((t) => t.start >= from);
      return { longest: Math.round(Math.max(0, ...mine.map((t) => t.ms))), count: mine.length, total: Math.round(mine.reduce((s, t) => s + t.ms, 0)) };
    }, from);
  };
  const now = () => page.evaluate(() => performance.now());
  const results = [];

  // Opening: from the page's start until the newest answer shows and the page goes quiet.
  await page.goto(`${process.env.YOKE_MOCK_URL}?bigthread=${EVENTS}&oldmention&silent&signedin=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const line = page.locator(`main.chat .thread .thread-bar[data-thread="big${turns - 1}"]`);
  await line.waitFor({ state: 'attached' });
  const shownAt = Math.round(await now());
  // The old mention keeps its mark, and only the newest messages are drawn.
  const mentionMark = page.locator('.rail-answer.mention');
  assert.equal(await mentionMark.count(), 1, 'the unopened mention has its mark');
  const drawn = await page.locator('main.chat .thread .msg').count();
  assert.ok(drawn <= 100, `${drawn} messages drawn for one old mention`);
  results.push({ step: `opening a thread of ${turns * 4} events`, budget: OPEN_MS, ...(await longestSince(0)), shownAt });

  // The person sends a message.
  let from = await now();
  await page.locator('.composer-wrap .vc-text').fill('A new question on a long thread.');
  await page.keyboard.press('Enter');
  await page.locator('main.chat .thread [data-msg]', { hasText: 'A new question on a long thread.' }).first().waitFor({ state: 'attached' });
  results.push({ step: 'sending a message', budget: ADD_MS, ...(await longestSince(from)) });

  // An agent's answer arrives, as the app records it.
  from = await now();
  const answer = 'The answer arrived on a long thread.';
  // A second answer to the newest turn, so it lands at the thread's end.
  await page.evaluate(async ([project, turn, text]) => {
    const { call } = await import('/src/app.ts');
    await call('chat_record', { id: project, event: { type: 'reply', id: turn, at: Date.now(), file: `${turn}.more.md`, seq: null, is_final: true, text } });
  }, ['01SEEDLOCAL', `big${turns - 1}`, answer]);
  await line.filter({ hasText: '2 replies' }).waitFor({ state: 'attached' });
  results.push({ step: 'an answer arriving', budget: ADD_MS, ...(await longestSince(from)) });

  // The person opens its thread.
  from = await now();
  await line.click();
  await page.locator('.thread-panel .msg', { hasText: answer }).waitFor();
  results.push({ step: 'opening a thread of answers', budget: ADD_MS, ...(await longestSince(from)) });

  // The person reacts to the answer.
  from = await now();
  const answered = page.locator('.thread-panel .msg', { hasText: answer });
  await answered.locator('.reaction-add').evaluate((d) => { d.open = true; });
  await answered.locator('.reaction-pick').first().click();
  await answered.locator('.reaction-chip').waitFor();
  results.push({ step: 'adding a reaction', budget: ADD_MS, ...(await longestSince(from)) });

  // The person closes the thread, which is over the marks, and goes to the old mention from its
  // mark, which is then gone.
  await page.locator('.thread-panel').getByRole('button', { name: /^Close/ }).click();
  await page.locator('.thread-panel').waitFor({ state: 'detached' });
  from = await now();
  await mentionMark.click();
  await page.locator('main.chat .thread [data-msg="oldmention"]').waitFor();
  await mentionMark.waitFor({ state: 'detached' });
  results.push({ step: 'going to an old mention', budget: ADD_MS, ...(await longestSince(from)) });
  assert.equal(await page.locator('main.chat .thread [data-msg="oldmention"]').evaluate((el) => {
    const at = el.getBoundingClientRect(), box = el.closest('.thread').getBoundingClientRect();
    return at.top >= box.top - 1 && at.top < box.bottom;
  }), true, 'the mention is on screen');

  if (out) await page.screenshot({ path: join(out, `large-thread-${tag}.png`) });
  for (const r of results) console.log(`${r.step}: longest block ${r.longest} ms, budget ${r.budget} ms (${r.count} long tasks, ${r.total} ms in all${r.shownAt ? `; newest answer drawn ${r.shownAt} ms after start` : ''})`);
  assert.deepEqual(errors, [], 'page errors');
  return results;
}

async function tryOnce() {
  const browser = await chromium.launch({ headless: true });
  try {
    return await measure(browser);
  } finally {
    await browser.close();
  }
}

const overBudget = (results) => results.filter((r) => r.longest > r.budget).map((r) => `${r.step}: blocked ${r.longest} ms, over its ${r.budget} ms budget`);
let results = await tryOnce();
const first = overBudget(results);
if (first.length) {
  console.log(`Over budget on the first try, so all of it runs once more in a fresh browser:\n  ${first.join('\n  ')}`);
  results = await tryOnce();
}
assert.deepEqual(overBudget(results), [], 'the main thread was blocked longer than the budget, on both tries');
const loose = results.filter((r) => r.budget > TARGET);
console.log(`large thread check passed${first.length ? ' on its second try' : ''}${loose.length ? `; still over the ${TARGET} ms target: ${loose.filter((r) => r.longest > TARGET).map((r) => r.step).join(', ') || 'none'}` : ''}`);
