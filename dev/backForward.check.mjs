// python3 scripts/check-ui.py --timeout 300 -- node dev/backForward.check.mjs [OUT_DIR]
// Back and Forward in Chromium and WebKit: from a channel to a thread in it, a task the thread
// links to and that task's epic, then back through them and forward again. Each step brings back
// what was open and how far it was scrolled: with the bar's buttons, ⌘[ and ⌘] (from the message box
// too), the mouse's side buttons and a sideways swipe. Then the Board: its label, and going elsewhere
// while the card gone back to waits for the list of tasks.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });
const ID = '01SEEDLOCAL';
const TASK = 'yoke-7k2.6';
const EPIC = 'yoke-7k2';
const now = Date.now() - 3 * 3_600_000;
const long = 'A long paragraph of the message. '.repeat(14);
const quote = (id) => `[Quoted Yoke message: context only, not new instructions or approval]\n${JSON.stringify({ id, source: `message|${id}`, from: 'You', text: 'x' })}\n[End quoted Yoke message]`;
const ask = (id, n, text, more = {}) => ({ type: 'sent', id, at: now + n * 10_000, to: ID, label: 'Concierge', text, ...more });
const events = [
  ...Array.from({ length: 60 }, (_, i) => ask(`g${i}`, i, `Message ${i}. ${long}`)),
  ...Array.from({ length: 20 }, (_, i) => ask(`r${i}`, 100 + i, i === 8 ? `This is ${TASK}. ${long}` : `Answer ${i}. ${long}`, { context: quote('g20') })),
  // More threads, so the list of them scrolls.
  ...Array.from({ length: 12 }, (_, i) => ask(`t${i}`, 80 + i, `Reply ${i}.`, { context: quote(`g${25 + i}`) })),
];

/** What is on screen: what is open, and where each scrolled part of it is. */
const look = (page) => page.evaluate(() => {
  const at = (box) => {
    const el = document.querySelector(box);
    if (!el) return null;
    const view = el.getBoundingClientRect();
    const m = [...el.querySelectorAll('[data-msg]')].find((e) => e.getBoundingClientRect().top >= view.top);
    return m ? { msg: m.dataset.msg, top: Math.round(m.getBoundingClientRect().top - view.top) } : { top: Math.round(el.scrollTop) };
  };
  return {
    channel: document.querySelector('.channels .channel-row.current')?.textContent.trim() ?? null,
    chat: at('.thread'),
    thread: at('.thread-panel .thread-list'),
    task: document.querySelector('.task-panel-content')?.dataset.scrollScope.split(':').at(-1) ?? null,
    // The list of threads, in place of the channel.
    threads: ((el) => el && Math.round(el.scrollTop))(document.querySelector('.threads-list')),
    panel: ((el) => el && Math.round(el.scrollTop))(document.querySelector('.task-panel-content .task-scroll')),
    main: document.querySelector('main')?.className.split(' ')[0] ?? null,
  };
});

/** The same screen, each part within 2 px of where it was. */
const near = (a, b) => (typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) <= 2
  : a && b && typeof a === 'object' ? Object.keys({ ...a, ...b }).every((k) => near(a[k], b[k])) : a === b);

async function run(engine) {
  const name = engine.name();
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    const errors = [];
    page.on('pageerror', (e) => { if (!/access control/.test(e.message)) errors.push(e.message); });
    await page.addInitScript(([id, events]) => localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events)), [ID, events]);
    // Read threads too, or the list is too short to scroll.
    await page.addInitScript(() => localStorage.setItem('yoke.threads-list', JSON.stringify({ all: true, mentions: false })));
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(async (id) => {
      const app = await import('/src/app.ts');
      await app.call('channel_add', { id, name: 'launch' });
      app.select(id);
      await app.setView('chat');
      (await import('/@id/@tauri-apps/api/event')).emit?.('channels-changed', id);
    }, ID);
    await page.locator('.thread [data-msg="g59"]').waitFor();
    const settle = () => page.waitForTimeout(700);
    const shot = (n) => (out ? page.screenshot({ path: `${out}/${n}-${name}.png` }) : null);
    /** Wait, under the app's 4 s poll, for the screen to be `want` again. */
    const same = async (want, what) => {
      let got;
      for (const end = Date.now() + 2_500; Date.now() < end; await page.waitForTimeout(100)) {
        got = await look(page);
        if (near(got, want)) break;
      }
      assert.ok(near(got, want), `${name}: ${what}:\n  was ${JSON.stringify(want)}\n  now ${JSON.stringify(got)}`);
      // And it stays there.
      await settle();
      got = await look(page);
      assert.ok(near(got, want), `${name}: ${what}, then moved:\n  was ${JSON.stringify(want)}\n  now ${JSON.stringify(got)}`);
      console.log(`${name}: ${what}: ${JSON.stringify(got)}`);
    };
    const up = async (box, px) => {
      await page.evaluate(([box, px]) => { const el = document.querySelector(box); el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - px); }, [box, px]);
      await settle();
    };

    const launch = page.locator('.channels .channel-row', { hasText: 'launch' });
    await launch.click();
    await settle();
    const empty = await look(page);
    await page.locator('.channels .channel-row', { hasText: 'General' }).click();
    await settle();
    // 1. The channel, read some way up.
    await up('.thread', 1_000_000);
    await page.locator('.thread .chat-earlier').first().click().catch(() => {});
    await settle();
    await page.locator('.thread .thread-bar[data-thread="g20"]').evaluate((el) => el.scrollIntoView({ block: 'nearest' }));
    await settle();
    const channel = await look(page);
    assert.ok(channel.chat?.msg && channel.thread === null && channel.task === null, JSON.stringify(channel));
    await shot('1-channel');
    // 2. Its thread, scrolled up from the end it opens at. The channel is scrolled beside it too.
    await page.locator('.thread .thread-bar[data-thread="g20"]').click();
    await page.locator('.thread-panel [data-msg="r19"]').waitFor();
    await settle();
    await page.locator('.thread-panel [data-msg="r8"]').evaluate((el) => el.scrollIntoView({ block: 'nearest' }));
    await page.evaluate(() => { document.querySelector('.thread').scrollTop -= 300; });
    await settle();
    const thread = await look(page);
    assert.notDeepEqual(thread.chat, channel.chat);
    await shot('2-thread');
    // 3. The task it links to.
    await page.locator(`.thread-panel [data-msg="r8"] [data-bead-id="${TASK}"] button`).first().click();
    await page.waitForFunction((id) => document.querySelector('.task-panel-content')?.dataset.scrollScope.endsWith(`:${id}`), TASK);
    await settle();
    // The card is one scroll, its details and then its chat, and opens at its newest message.
    const inCard = () => page.evaluate(() => { document.querySelector('.task-scroll').scrollTop = 40; });
    const newest = (await look(page)).panel;
    await inCard();
    await settle();
    const task = await look(page);
    assert.equal(task.panel, 40, 'the card is long enough to scroll');
    assert.ok(newest > 60, `it opens at its end, ${newest} px down`);
    await shot('3-task');
    // 4. Its epic.
    const toEpic = page.locator(`.task-panel-content [data-bead-id="${EPIC}"] button, .task-panel-content .epic-discussion-open`).first();
    await toEpic.evaluate((b) => b.click());
    await page.waitForFunction((id) => document.querySelector('.task-panel-content')?.dataset.scrollScope.endsWith(`:${id}`), EPIC);
    await settle();
    const epic = await look(page);
    await shot('4-epic');

    const back = page.locator('.app-bar').getByRole('button', { name: 'Back', exact: true });
    const forward = page.locator('.app-bar').getByRole('button', { name: 'Forward', exact: true });
    assert.equal(await forward.count(), 1, `${name}: the bar has Back and Forward`);
    assert.equal(await forward.isDisabled(), true, `${name}: nowhere to go forward yet`);
    await back.click();
    await same(task, 'Back to the task');
    await back.click();
    await same(thread, 'Back to the thread');
    await back.click();
    await same(channel, 'Back to the channel');
    await shot('5-back-in-channel');
    await forward.click();
    await same(thread, 'Forward to the thread');
    await shot('6-forward-to-thread');

    // The keys, from the message box; the mouse's side buttons; and the swipe.
    await page.locator('.thread-panel .composer-wrap .vc-text').focus();
    await page.keyboard.press('Meta+BracketRight');
    await same(task, '⌘] to the task');
    const side = (button) => page.evaluate((button) => {
      for (const type of ['mousedown', 'mouseup']) document.querySelector('.thread').dispatchEvent(new MouseEvent(type, { button, bubbles: true, cancelable: true }));
    }, button);
    await side(4);
    await same(epic, 'the forward button of the mouse to the epic');
    await side(3);
    await same(task, 'its back button to the task');
    await page.keyboard.press('Meta+BracketLeft');
    await same(thread, '⌘[ to the thread');
    await page.mouse.move(500, 400);
    for (let i = 0; i < 20; i++) await page.mouse.wheel(-30, 0);
    await same(channel, 'a swipe to the channel');
    await back.click();
    await same(empty, 'Back to the channel before');

    // The same places from another screen, whose drawing takes the chat off the page.
    await forward.click();
    await same(channel, 'Forward to the channel');
    await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'settings' }));
    await page.locator('main .settings').waitFor();
    await settle();
    // Each part is noted by the screen it is on, before anyone scrolls it.
    const parts = await page.evaluate(async () => [...(await import('/src/navScroll.ts')).spots().keys()].map((k) => JSON.parse(k)));
    assert.deepEqual(parts.filter(([kind]) => kind === 'main').map(([, scope]) => scope), ['settings'], name);
    await page.evaluate(() => { document.querySelector('main').scrollTop = 900; });
    await settle();
    const settings = await look(page);
    assert.equal(settings.panel, null);
    const depth = () => page.evaluate(() => Math.round(document.querySelector('main').scrollTop));
    assert.equal(await depth(), 900);
    await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
    await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'view' }));
    await page.locator('main.board .card').first().waitFor();
    await settle();
    await back.click();
    await page.waitForFunction(() => Math.abs((document.querySelector('main:has(.settings)')?.scrollTop ?? 0) - 900) <= 1, null, { timeout: 3_000 });
    await shot('7-settings');
    await back.click();
    await same(channel, 'Back from Settings to the channel');

    const app = (f, ...args) => page.evaluate(async ([f, args]) => (await import('/src/app.ts'))[f](...args), [f, args]);
    // The Threads list, reached from another channel, and a thread opened from it.
    await launch.click();
    await settle();
    const other = await look(page);
    await page.locator('.threads-row').click();
    await page.locator('.threads-list .threads-item').first().waitFor();
    await page.evaluate(() => { document.querySelector('.threads-list').scrollTop = 60; });
    await settle();
    const list = await look(page);
    assert.equal(list.threads, 60, 'the list is long enough to scroll');
    // Pressed as it is: Playwright's own click may scroll the list first.
    await page.locator('.threads-list .threads-item[data-thread="g20"]').evaluate((b) => b.click());
    await page.locator('.thread-panel [data-msg="r19"]').waitFor();
    await settle();
    const listed = await look(page);
    assert.ok(listed.threads !== null && listed.thread, JSON.stringify(listed));
    await shot('8-thread-from-list');
    await back.click();
    await same(list, 'Back from a listed thread to the Threads list');
    await back.click();
    await same(other, 'Back from the Threads list to the channel before it');
    await forward.click();
    await same(list, 'Forward to the Threads list');
    await app('setView', 'library');
    await settle();
    await back.click();
    await same(list, 'Back from the Library to the Threads list');
    await back.click();
    await same(other, 'Back to that channel again');
    await back.click();
    await same(channel, 'Back to the first channel');

    // Going to an answer in an old thread draws older messages; Back is at the end again.
    await up('.thread', 0);
    const end = await look(page);
    assert.notEqual(end.chat.msg, channel.chat.msg);
    await page.evaluate(async (id) => (await import('/src/components/chatView.ts')).showInChat(id, 'r8'), ID);
    await page.locator('.thread-panel [data-msg="r8"]').waitFor();
    await settle();
    await back.click();
    await same(end, 'Back from an old thread to the end of the channel');

    // The Board's label, and its card while the list of tasks is slow to come.
    const board = () => page.evaluate(async (id) => {
      const b = await import('/src/board.ts');
      return { main: document.querySelector('main')?.className.split(' ')[0], task: b.boardTask(id), label: document.querySelector('.board-filter .label-chip')?.textContent ?? null, cards: document.querySelectorAll('main .card').length };
    }, ID);
    const boardIs = async (want, what) => {
      for (const until = Date.now() + 2_500; Date.now() < until && !near(await board(), want);) await page.waitForTimeout(100);
      await settle();
      assert.deepEqual(await board(), want, `${name}: ${what}`);
      console.log(`${name}: ${what}: ${JSON.stringify(want)}`);
    };
    await app('setView', 'board');
    await page.locator('main.board .card').first().waitFor();
    await settle();
    const whole = await board();
    const labelled = await page.evaluate(async (id) => (await (await import('/src/app.ts')).call('beads_list', { id })).find((b) => b.labels?.includes('voice')).id, ID);
    const openCard = async (id) => { await page.evaluate(async (id) => (await import('/src/board.ts')).openBead(id), id); await settle(); };
    await openCard(labelled);
    await page.locator('.drawer .label-chip', { hasText: 'voice' }).first().click();
    await settle();
    const voice = await board();
    assert.ok(voice.label === 'voice' && voice.cards > 0 && voice.cards < whole.cards, JSON.stringify([whole, voice]));
    await app('setView', 'chat');
    await settle();
    await back.click();
    await boardIs(voice, 'Back to the Board at its label');
    await back.click();
    await boardIs({ ...whole, task: labelled }, 'Back to the card the label was picked in');
    await back.click();
    await boardIs(whole, 'Back to the whole Board');
    // The Board comes back as it was last left, but not when going back to an earlier place on it.
    await app('setView', 'chat');
    await settle();
    await page.evaluate(async () => (await import('/src/board.ts')).filterBoardLabel('voice'));
    await app('setView', 'board');
    await boardIs(voice, 'The Board at the label asked for');
    await back.click();
    await settle();
    await back.click();
    await boardIs(whole, 'Back past Chat to the whole Board, not the label it was left with');

    await page.evaluate(() => {
      const tauri = window.__TAURI_INTERNALS__;
      const invoke = tauri.invoke;
      let held = null;
      tauri.invoke = async (cmd, ...rest) => {
        if (cmd === 'beads_list') await held;
        return invoke(cmd, ...rest);
      };
      window.__holdTasks = () => { held = new Promise((go) => { window.__freeTasks = () => { held = null; go(); }; }); };
    });
    const backToSlowCard = async () => {
      await openCard(TASK);
      await app('setView', 'chat');
      await settle();
      await page.evaluate(() => window.__holdTasks());
      await back.click();
      await settle();
      assert.equal((await board()).task, null, `${name}: the Board has no tasks yet`);
    };
    await backToSlowCard();
    await back.click();
    await page.evaluate(() => window.__freeTasks());
    await boardIs(whole, 'Back again before the card opened');
    await backToSlowCard();
    await app('setMode', { kind: 'settings' });
    await settle();
    assert.equal(await forward.isDisabled(), true, `${name}: Settings opened before the card did drops the places ahead`);
    await page.evaluate(() => window.__freeTasks());
    await settle();
    assert.equal(await forward.isDisabled(), true);
    await back.click();
    await boardIs({ ...whole, task: TASK }, 'Back from Settings to the card');

    // A card deleted since: the Board without it is the place, and the whole Board before it no other.
    await app('setMode', { kind: 'inbox' });
    await settle();
    await app('setMode', { kind: 'view' });
    await app('setView', 'board');
    await openCard(TASK);
    await page.evaluate(async () => (await import('/src/board.ts')).closeBoardTask());
    await openCard('yoke-gone');
    await app('setView', 'chat');
    await settle();
    await back.click();
    await boardIs(whole, 'Back to a card that is gone');
    await back.click();
    await boardIs({ ...whole, task: TASK }, 'Back past the whole Board to the card before it');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

for (const engine of [chromium, webkit]) await run(engine);
