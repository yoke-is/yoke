// Headless check that the chat keeps a reader's place: scrolled up (far, or a little), the
// thread stays put through polls, new turns, a picture, a late note on an older turn being
// rebuilt and a reply read aloud; at the end, it follows new turns.
//   python3 scripts/check-ui.py --timeout 300 -- node dev/chatScroll.check.mjs [OUT_DIR]
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? null;
const ID = '01SEEDLOCAL';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
// A long thread: 150 answered questions with two-paragraph answers, and four still waiting for
// their answer, which arrives (and is read aloud) during the check.
const seeded = [
  ...Array.from({ length: 150 }, (_, i) => [
    { type: 'sent', id: `q${i}`, at: 1_000 + i * 10, to: ID, label: 'Concierge', text: `Question ${i}` },
    { type: 'reply', id: `q${i}`, at: 1_001 + i * 10, file: `q${i}.md`, seq: null, is_final: true, text: `Answer ${i}, first paragraph.\n\nAnswer ${i}, second paragraph.` },
  ]).flat(),
  ...['wait1', 'wait2', 'wait3', 'wait4'].map((id, i) => ({ type: 'sent', id, at: 3_000 + i, to: ID, label: 'Concierge', text: `Still waiting ${i}` })),
];

const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const failures = [];
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(60_000);
  // Keep the mock microphone quiet while testing reply playback and reader scrolling.
  await page.route("**/dev/voice-events.json*", route => route.fulfill({ contentType: "application/javascript", body: "export default [];" }));
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(([key, events]) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    // The waiting questions are recent, so the app polls for their answers.
    localStorage.setItem(key, JSON.stringify(events.map((e) => (e.id.startsWith('wait') ? { ...e, at: Date.now() } : e))));
  }, [`yoke-mock-thread-${ID}`, seeded]);
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent&voice&signedin=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.locator('.thread [data-msg="wait3"]').waitFor({ state: 'attached' });

  // Where the reader is: the scroll position, and the top visible message (by its text, since a
  // late note renumbers its turn's replies) with its offset from the view's top.
  const place = () => page.evaluate(() => {
    const t = document.querySelector('.thread');
    const box = t.getBoundingClientRect();
    const m = [...t.querySelectorAll('[data-msg]')].find((m) => m.getBoundingClientRect().bottom > box.top + 1);
    return { top: Math.round(t.scrollTop), fromEnd: Math.round(t.scrollHeight - t.scrollTop - t.clientHeight), msg: m?.dataset.msg, text: m?.textContent.slice(0, 160), offset: m && Math.round(m.getBoundingClientRect().top - box.top) };
  });
  /** Wait until the thread's size, position and content have been still for 400ms. */
  const settled = async (at) => {
    await page.evaluate(() => delete window.__threadSettle);
    await page.waitForFunction(() => {
      const t = document.querySelector('.thread');
      const now = `${t.scrollTop}|${t.scrollHeight}|${t.querySelectorAll('[data-msg]').length}`;
      const s = (window.__threadSettle ??= { at: performance.now(), last: now });
      if (s.last !== now) Object.assign(s, { at: performance.now(), last: now });
      return performance.now() - s.at >= 400;
    }, null, { polling: 'raf', timeout: 20_000 }).catch((e) => { throw new Error(`${at}: the thread kept changing for 20s`, { cause: e }); });
  };
  const shown = ({ top, fromEnd, msg, offset }) => JSON.stringify({ top, fromEnd, msg, offset });
  const polls = () => page.evaluate(() => (window.__chatBytes ?? []).filter((c) => c.cmd === 'chat_poll').length);
  const afterPolls = async (n) => { const from = await polls(); await page.waitForFunction(([from, n]) => (window.__chatBytes ?? []).filter((c) => c.cmd === 'chat_poll').length >= from + n, [from, n]); };
  const record = (event) => page.evaluate(async ([id, event]) => { const { call } = await import('/src/app.ts'); await call('chat_record', { id, event }); }, [ID, event]);
  const scrollTo = async (fromEnd, at) => {
    await page.evaluate((up) => { const t = document.querySelector('.thread'); t.scrollTop = t.scrollHeight - t.clientHeight - up; }, fromEnd);
    await settled(at);
  };

  await page.locator('[data-mode="speak"]').click();
  await page.locator('.vc-mute').waitFor();
  let n = 0;
  const cases = {
    polls: async () => afterPolls(2),
    'a new post': async () => { const id = `post${++n}`; await record({ type: 'posted', id, at: Date.now(), file: `${id}.md`, text: 'A post while you read.' }); await page.locator(`.thread [data-msg^="${id}#"]`).waitFor({ state: 'attached' }); },
    'a picture': async () => { const id = `pic${++n}`; await record({ type: 'posted', id, at: Date.now(), file: `${id}.md`, text: `![shot](data:image/png;base64,${PNG})` }); await page.locator(`.thread [data-msg^="${id}#"] img`).waitFor({ state: 'attached' }); },
    'a late note on an older turn': async () => { const text = `Late note ${++n}`; await record({ type: 'reply', id: 'q148', at: Date.now(), file: `q148.${n}.md`, seq: n, is_final: false, text }); await page.locator('.thread', { hasText: text }).waitFor({ state: 'attached' }); },
  };
  let waiting = 0;
  const readAloud = async () => {
    const id = ['wait1', 'wait2', 'wait3'][waiting++];
    const before = await page.evaluate(() => window.__tts.filter((x) => x[0] === 'tts_speak').length);
    await record({ type: 'reply', id, at: Date.now(), file: `${id}.md`, seq: null, is_final: true, text: ['One', 'Two', 'Three'].map((w) => `${w} paragraph of the answer, read aloud.`).join('\n\n') });
    // The third paragraph has started, so the reading has moved on twice.
    await page.waitForFunction((b) => window.__tts.filter((x) => x[0] === 'tts_speak').length >= b + 3, before, { timeout: 30_000 });
  };

  for (const [where, up] of [['far up', 1500], ['a little up', 30]]) {
    for (const [name, run] of [...Object.entries(cases), ['a reply read aloud', readAloud]]) {
      const at = `${where}, ${name}`;
      await scrollTo(up, at);
      const before = await place();
      await run();
      await settled(at);
      const after = await place();
      console.log(`${at}: ${shown(before)} -> ${shown(after)}`);
      if (after.text !== before.text || Math.abs(after.offset - before.offset) > 1) failures.push(`${at}: the view moved from ${before.msg} at ${before.offset}px to ${after.msg} at ${after.offset}px`);
    }
  }
  // At the end, new turns and a reading are followed.
  for (const [name, run] of [['a new post', cases['a new post']], ['a picture', cases['a picture']]]) {
    const at = `at the end, ${name}`;
    await scrollTo(0, at);
    await run();
    await settled(at);
    const after = await place();
    console.log(`${at}: -> ${shown(after)}`);
    if (after.fromEnd > 1) failures.push(`${at}: left ${after.fromEnd}px from the end`);
  }
  {
    const at = 'at the end, a reply read aloud';
    await scrollTo(0, at);
    await readAloud();
    await settled(at);
    const seen = await page.evaluate(() => {
      const t = document.querySelector('.thread').getBoundingClientRect();
      const r = document.querySelector('.thread [data-msg^="wait3"] .reply-body p:last-of-type')?.getBoundingClientRect();
      return !!r && r.bottom > t.top && r.top < t.bottom;
    });
    console.log(`${at}: the paragraph being read is in view: ${seen}`);
    if (!seen) failures.push(`${at}: the reading wasn't followed`);
  }
  // The browser delivers the scroll event on a later frame. Draw several chunks of
  // a live reply between moving the viewport and that event.
  await scrollTo(0, 'before the next progress update');
  const duringReply = await page.evaluate(async (id) => {
    const { chat } = await import('/src/chat.ts');
    const { render } = await import('/src/app.ts');
    const t = document.querySelector('.thread');
    t.scrollTop -= 30;
    const before = t.scrollTop;
    for (let seq = 1; seq <= 3; seq++) {
      chat.threads.set(id, [...chat.threads.get(id), {
        type: 'reply', id: 'wait4', at: Date.now(), file: `wait4.progress-${seq}.md`,
        seq, is_final: false, text: `Streaming progress ${seq}`,
      }]);
      render();
      await Promise.resolve();
    }
    return { before, after: t.scrollTop, text: t.textContent.includes('Streaming progress 3') };
  }, ID);
  console.log(`scrolled up during streaming: ${JSON.stringify(duringReply)}`);
  assert.equal(duringReply.text, true);
  assert.equal(duringReply.after, duringReply.before, 'keeps the scroll done before the next scroll event');
  await record({
    type: 'reply', id: 'wait4', at: Date.now(), file: 'wait4.md', seq: null, is_final: true,
    text: Array.from({ length: 12 }, (_, i) => `Final streaming answer, paragraph ${i + 1}.`).join('\n\n'),
  });
  await page.getByText('Final streaming answer, paragraph 12.', { exact: true }).waitFor({ state: 'attached' });
  await settled('after the final reply');
  assert.equal((await place()).top, duringReply.before);
  assert.ok((await place()).fromEnd > 1);
  if (out) await page.locator('.thread').screenshot({ path: `${out}/chat-scroll.png` });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
assert.deepEqual(failures, [], failures.join('\n'));
console.log('chat scroll check passed');
