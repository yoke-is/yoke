// python3 scripts/check-ui.py -- node dev/viewPlace.check.mjs
// Coming back to the chat from another view leaves the reader where they were, in Chromium and
// WebKit: at the end it stays at the end, with what came in meanwhile in view, and further up the
// same message sits where it did. Also when the window crossed the chat's narrow width
// (src/chatNarrow.ts), while they were away or with the chat on screen, and when they left before a
// scroll had settled. A thread open beside the chat is open again, at its own place.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';
import { inApp } from './threadFixture.mjs';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const HERE = '01SEEDLOCAL';
const WIDE = { width: 1280, height: 860 }, SMALL = { width: 1000, height: 860 };

// A thread of its own to open, above everything that comes in later.
const now = Date.now() - 3_600_000;
const THREAD = [{ type: 'sent', id: 'ask', at: now, to: HERE, label: 'Concierge', text: 'What is left to do?' },
  ...Array.from({ length: 14 }, (_, i) => ({ type: 'reply', id: 'ask', at: now + 1000 * (i + 1), file: `ask-${i}.md`, seq: null, is_final: true, text: `Answer ${i}. ${'A line of the answer. '.repeat(20)}` }))];

/** In the page: the first message that starts in the view, where, how far the end is, and the layout. */
const place = (list = '.thread') => {
  const t = document.querySelector(list);
  if (!t) return { left: NaN };
  const view = t.getBoundingClientRect();
  const m = [...t.querySelectorAll('[data-msg]')].find((e) => e.getBoundingClientRect().top >= view.top);
  return { msg: m?.dataset.msg, top: m ? m.getBoundingClientRect().top - view.top : null, left: t.scrollHeight - t.clientHeight - t.scrollTop,
    room: t.scrollHeight - t.clientHeight, narrow: document.querySelector('main.chat').classList.contains('narrow') };
};

async function run(engine) {
  const bad = [];
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: WIDE });
    await page.addInitScript(([id, events]) => localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events)), [HERE, THREAD]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const view = (v) => inApp(page, '/src/app.ts', (app, v) => { void app.setView(v); }, v);
    const show = (id) => inApp(page, '/src/app.ts', (app, id) => { app.select(id); }, id);
    /** Record events in order, without waiting for them in the page. */
    const recordAll = (events) => inApp(page, '/src/app.ts', ({ call }, [id, events]) => { for (const event of events) void call('chat_record', { id, event }); }, [HERE, events]);
    const twoFrames = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const settle = () => page.waitForTimeout(400);
    /** The event with this file is in the thread. */
    const came = async (file) => {
      const has = () => inApp(page, '/src/chat.ts', ({ chat }, [id, file]) => (chat.threads.get(id) ?? []).some((e) => e.file === file), [HERE, file]);
      for (let i = 0; !await has(); i++) {
        assert.ok(i < 100, `${engine.name()}: ${file} never came`);
        await page.waitForTimeout(100);
      }
    };
    let sent = 0;
    const arrives = async (text = 'short.') => {
      const id = `new${sent++}`;
      await recordAll([{ type: 'posted', id, at: Date.now(), file: `${id}.md`, text: `${id}: ${text}` }]);
      await came(`${id}.md`);
      return `${id}#0`;
    };
    await show(HERE);
    await view('chat');
    await page.locator('.channels .channel-row').first().waitFor();
    for (let i = 0; i < 24; i++) await arrives();
    await settle();

    const start = async (up) => {
      await page.setViewportSize(WIDE);
      await settle();
      await page.evaluate((up) => { const t = document.querySelector('.thread'); t.scrollTop = t.scrollHeight - t.clientHeight - up; }, up);
      await settle();
      const at = await page.evaluate(place);
      assert.ok(at.msg && at.room > 700 && Math.abs(at.left - up) <= 1 && !at.narrow, `${engine.name()}: starts ${up}px up in the wide layout (${JSON.stringify(at)})`);
      return at;
    };
    const judge = (what, was, now, newest) => {
      const kept = now.msg === undefined ? false : was.left <= 1 ? now.left <= 1 : now.msg === was.msg && Math.abs(now.top - was.top) <= 1;
      console.log(`${kept ? 'ok ' : 'BAD'} ${engine.name()}: ${what}: ${was.msg} at ${was.top.toFixed(1)}px, ${was.left.toFixed(1)}px from the end -> ${now.msg} at ${now.top?.toFixed(1)}px, ${now.left.toFixed(1)}px from the end${newest ? `, ${newest} came` : ''}`);
      if (!kept) bad.push(what);
    };

    // Short messages at the end: long ones wrap to more lines in the wide layout, which hides a view
    // moved up from the end. Further up it is long ones above the reader that move them.
    for (const up of [0, 500]) {
      if (up) for (let i = 0; i < 6; i++) await arrives('A long paragraph of the message. '.repeat(18));
      const from = up ? `${up}px up` : 'at the end';
      for (const other of ['board', 'library']) for (const more of [false, true]) {
        const was = await start(up);
        await view(other);
        await page.locator('main.chat').waitFor({ state: 'detached' });
        await settle();
        const newest = more ? await arrives() : null;
        await view('chat');
        await twoFrames();
        const what = `${from}, back from ${other}${more ? ' after a new message' : ''}`;
        judge(`${what}, at once`, was, await page.evaluate(place), newest);
        await settle();
        judge(what, was, await page.evaluate(place), newest);
      }
      {
        await start(up);
        // Left at once, before the chat has read the place again.
        const was = await page.evaluate((up) => {
          const t = document.querySelector('.thread');
          t.scrollTop -= up ? 40 : 0;
          return new Promise((r) => requestAnimationFrame(() => r()));
        }, up).then(() => page.evaluate(place));
        await view('board');
        await settle();
        await view('chat');
        await settle();
        judge(`${from}, back after leaving mid-scroll`, was, await page.evaluate(place));
      }
      for (const away of [true, false]) {
        const was = await start(up);
        if (away) { await view('board'); await settle(); }
        await page.setViewportSize(SMALL);
        await settle();
        if (away) { await view('chat'); await settle(); }
        const small = await page.evaluate(place);
        assert.ok(small.narrow, `${engine.name()}: the smaller window has the narrow layout`);
        judge(`${from}, window made narrow ${away ? 'while away' : 'on the chat'}`, was, small);
        const before = small;
        if (away) { await view('board'); await settle(); }
        await page.setViewportSize(WIDE);
        await settle();
        if (away) { await view('chat'); await settle(); }
        const wide = await page.evaluate(place);
        assert.ok(!wide.narrow, `${engine.name()}: the wide window has the wide layout`);
        judge(`${from}, window made wide ${away ? 'while away' : 'on the chat'}`, before, wide);
      }
    }

    // A thread beside the chat.
    const LIST = '.thread-panel .thread-list';
    const reopen = async () => {
      await inApp(page, '/src/threadOpen.ts', ({ setThread }, id) => { setThread(id, 'ask'); }, HERE);
      await inApp(page, '/src/app.ts', ({ render }) => { render(); });
    };
    await reopen();
    await page.locator(LIST).waitFor();
    for (const up of [600, 0]) for (const more of [false, true]) {
      const chat = await start(500);
      await page.evaluate(([list, up]) => { const t = document.querySelector(list); t.scrollTop = t.scrollHeight - t.clientHeight - up; }, [LIST, up]);
      await settle();
      const was = await page.evaluate(place, LIST);
      assert.ok(Math.abs(was.left - up) <= 1 && was.msg, `${engine.name()}: the thread is ${up}px up (${JSON.stringify(was)})`);
      await view('board');
      await page.locator('.thread-panel').waitFor({ state: 'detached' });
      await settle();
      if (more) {
        const file = `late-${Date.now()}.md`;
        await recordAll([{ type: 'reply', id: 'ask', at: Date.now(), file, seq: null, is_final: true, text: `Late. ${'A line of the answer. '.repeat(20)}` }]);
        await came(file);
        await settle();
      }
      await view('chat');
      await settle();
      const what = `a thread left ${up ? `${up}px up` : 'at its end'}${more ? ', with a new answer' : ''}`;
      judge(what, was, await page.evaluate(place, LIST));
      judge(`the chat beside ${what}`, chat, await page.evaluate(place));
    }
    // Help asked for from the Board answers in the channel, which the thread left open doesn't cover.
    await view('board');
    await settle();
    // Looked at as the chat is drawn: once the greeting is saved, bringing it into view closes the thread too.
    const first = await inApp(page, '/src/components/helpCard.ts', ({ openHelp }) => {
      openHelp();
      return { chat: !!document.querySelector('main.chat'), thread: !!document.querySelector('.thread-panel') };
    });
    assert.ok(first.chat, `${engine.name()}: Help shows the chat at once`);
    if (first.thread) bad.push('a thread left open covers Help as it opens');
    await settle();
    if (await page.locator('.thread-panel').count()) bad.push('a thread left open covers Help');
    if (!await page.locator('main.chat .composer-wrap .vc-text').count()) bad.push('the message box is not in the channel for Help');
    await reopen();
    await page.locator(LIST).waitFor();
    // Closed by the reader, it stays closed.
    await page.locator('.thread-panel .side-panel-close').click();
    await view('board');
    await view('chat');
    await settle();
    if (await page.locator('.thread-panel').count()) bad.push('a thread they closed came back');

    // Opened from the list of threads, it comes back with the list behind it, laid out for its width.
    const listed = async () => ({ list: await page.locator('.threads-list').count(), thread: await page.locator('.thread-panel').count(),
      narrow: await page.evaluate(() => document.querySelector('main.chat').classList.contains('narrow')) });
    await page.locator('.threads-row').click();
    await page.locator('.threads-item[data-thread="ask"]').click();
    await page.locator(LIST).waitFor();
    for (const [size, narrow] of [[WIDE, false], [SMALL, true]]) {
      await page.setViewportSize(size);
      await settle();
      const was = await listed();
      assert.deepEqual(was, { list: 1, thread: 1, narrow }, `${engine.name()}: the list and its thread are open`);
      await view('board');
      await settle();
      await view('chat');
      await twoFrames();
      const now = await listed();
      if (JSON.stringify(now) !== JSON.stringify(was)) bad.push(`the list and its thread, ${narrow ? 'narrow' : 'wide'}, came back as ${JSON.stringify(now)}`);
    }
    // Scrolled down its list, past Show more, they come back to the same rows in the same place.
    await page.setViewportSize(WIDE);
    await page.locator('.thread-panel .side-panel-close').click();
    await view('board');
    await recordAll(Array.from({ length: 60 }, (_, i) => [
      { type: 'sent', id: `q${i}`, at: Date.now() - 2_000_000 + i, to: HERE, label: 'Concierge', text: `Question ${i}` },
      { type: 'reply', id: `q${i}`, at: Date.now() - 1_900_000 + i, file: `q${i}.md`, seq: null, is_final: true, text: `Answer ${i}` },
    ]).flat());
    await view('chat');
    await page.waitForTimeout(4500);
    await page.locator('.threads-row').click();
    await page.locator('.threads-more').click();
    await page.locator('.threads-item[data-thread="q0"]').click();
    await page.locator(LIST).waitFor();
    const rows = () => page.evaluate(() => { const l = document.querySelector('.threads-list'); return { top: l?.scrollTop, rows: l?.querySelectorAll('.threads-item').length }; });
    await settle();
    const listAt = await rows();
    assert.ok(listAt.top > 500 && listAt.rows > 55, `${engine.name()}: far down the list (${JSON.stringify(listAt)})`);
    const other = await inApp(page, '/src/app.ts', ({ state }, id) => state.projects.find((p) => p.id !== id).id, HERE);
    const trips = [
      ['the Board', async () => { await view('board'); await settle(); }],
      ["another project's chat", async () => { await show(other); await settle(); await show(HERE); }],
      ["the Board, then another project's chat", async () => { await view('board'); await show(other); await view('chat'); await settle(); await show(HERE); }],
    ];
    for (const [how, trip] of trips) {
      await trip();
      await view('chat');
      await settle();
      const listNow = await rows();
      if (listNow.rows !== listAt.rows || Math.abs(listNow.top - listAt.top) > 1) bad.push(`the list left at ${JSON.stringify(listAt)} for ${how} came back at ${JSON.stringify(listNow)}`);
    }
    // So does the thread itself, opened over that list.
    await reopen();
    for (const up of [600, 60, 0]) for (const [how, trip] of trips) {
      await page.evaluate(([list, up]) => { const t = document.querySelector(list); t.scrollTop = t.scrollHeight - t.clientHeight - up; }, [LIST, up]);
      await settle();
      const was = await page.evaluate(place, LIST);
      assert.ok(Math.abs(was.left - up) <= 1 && was.msg, `${engine.name()}: the thread is ${up}px up (${JSON.stringify(was)})`);
      await trip();
      await view('chat');
      await settle();
      judge(`a thread left ${up ? `${up}px up` : 'at its end'} for ${how}`, was, await page.evaluate(place, LIST));
    }
    // With no thread open, going back to the chat shows its channel.
    await page.setViewportSize(WIDE);
    await page.locator('.thread-panel .side-panel-close').click();
    await view('board');
    await view('chat');
    await settle();
    if (await page.locator('.threads-list').count()) bad.push('the list of threads, with no thread open, covers the channel');
  } finally {
    await browser.close();
  }
  return bad.map((what) => `${engine.name()}: ${what}`);
}

const results = await Promise.all([chromium, webkit].map(run));
assert.deepEqual(results.flat(), [], 'the reader is moved');
console.log('The chat keeps its place across views.');
