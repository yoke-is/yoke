// Headless check of a task's and an epic's card with a long chat, in wide, narrow and short
// windows, in Chromium and WebKit: the card opens at its newest message, with the title and the whole
// message box (Send, the talk key and Speak) in view; the details and the chat are one scroll, the
// only one, and the chat fills it; Details and Chat go to either; and the wheel moves that scroll
// alone. Then: a redraw neither moves a reader nor takes the box's words; the row under the title
// names the status and a task's epic, a
// blocked task's button opens what blocks it, and ARCI folds; and the talk key and Speak write in the card's box, not the
// chat's. The mic is the mock's (dev/voice-events.json); nothing records.
//   python3 scripts/check-ui.py --timeout 240 -- node dev/cardChat.check.mjs [OUT_DIR]
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });
const PROJECT = '01SEEDLOCAL';
const CARDS = { task: 'yoke-7k2.4', epic: 'yoke-7k2', blocked: 'yoke-7k2.5', needs: 'yoke-7k2.7' };
const KINDS = ['task', 'epic', 'blocked'];
const SIZES = [['wide', 1280, 900], ['narrow', 700, 800], ['phone', 390, 760], ['short', 1000, 560], ['wide-short', 1280, 719], ['wide-low', 1280, 720]];

async function open(browser, [, width, height], card, mode) {
  const context = await browser.newContext({ viewport: { width, height } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(([project, card, mode]) => {
    if (mode) localStorage.setItem('yoke.voice.mode', mode);
    const key = `yoke-mock-thread-${project}`;
    if (sessionStorage.seeded) return;
    sessionStorage.seeded = '1';
    const at = Date.now() - 3 * 3600_000;
    const events = [];
    for (let i = 0; i < 40; i++) {
      const id = `01CARDCHAT${String(i).padStart(3, '0')}`;
      events.push({ type: 'sent', id, at: at + i * 60_000, text: `re: ${card} question ${i}: does the box stay where it is while the history grows?`, to: project, label: 'AD' });
      events.push({ type: 'reply', id, at: at + i * 60_000 + 5000, file: `${id}.md`, seq: null, is_final: true, text: `Answer ${i}. It does, and only the messages above it scroll.` });
    }
    localStorage.setItem(key, JSON.stringify(events));
  }, [PROJECT, card, mode]);
  await page.goto(`${process.env.YOKE_MOCK_URL}?update=none&voice=1`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  // Whether the mock's mic is open.
  await page.evaluate(() => {
    const ipc = window.__TAURI_INTERNALS__, invoke = ipc.invoke.bind(ipc);
    window.__mic = false;
    ipc.invoke = (cmd, ...rest) => {
      if (cmd === 'voice_start') window.__mic = true;
      if (cmd === 'voice_stop') window.__mic = false;
      return invoke(cmd, ...rest);
    };
  });
  await page.evaluate(async (card) => {
    const [{ setView }, { landOn }] = await Promise.all([import('/src/app.ts'), import('/src/board.ts')]);
    landOn(card, false);
    setView('board');
  }, card);
  await page.locator('.drawer .task-chat .discussion-line').nth(79).waitFor({ timeout: 20_000 });
  await page.locator('.drawer .task-compose .vc-row').waitFor();
  return { page, context, errors };
}

const read = (page) => page.evaluate(() => {
  const panel = document.querySelector('.drawer');
  const box = (s) => {
    const r = panel.querySelector(s)?.getBoundingClientRect();
    return r && { top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height };
  };
  const chat = panel.querySelector('.task-scroll');
  // Fields aside, what in the panel a wheel can move.
  const scrollers = [...panel.querySelectorAll('.task-panel-content, .task-panel-content *')].filter((n) => !n.closest('.task-compose') && n.scrollHeight > n.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(n).overflowY)).map((n) => n.className);
  const current = panel.querySelector('.task-places:not([hidden]) [aria-current]')?.textContent;
  return {
    scrollers, current, talk: box('.task-chat'), head: box('.task-top'),
    panel: box('.task-panel-content'), window: { width: innerWidth, height: innerHeight },
    title: box('.drawer-head'), state: box('.task-state'), arci: box('.arci-rows > h3'), meta: box('.task-meta'), chat: box('.task-scroll'),
    compose: box('.task-compose'), text: box('.task-compose .vc-text'), send: box('.task-compose .vc-send'), hint: box('.task-compose .send-key-hint'),
    modes: [...panel.querySelectorAll('.task-compose .vc-row button')].filter((b) => b.offsetParent).map((b) => { const r = b.getBoundingClientRect(); return { name: b.textContent.trim(), left: r.left, right: r.right, bottom: r.bottom }; }),
    top: chat.scrollTop, fromEnd: chat.scrollHeight - chat.scrollTop - chat.clientHeight, long: chat.scrollHeight > chat.clientHeight * 2,
    panelTop: panel.querySelector('.task-panel-content').scrollTop + panel.scrollTop,
    priority: [...panel.querySelectorAll('[aria-label^="Priority "]')].filter((n) => n.getClientRects().length).length,
    sideways: panel.querySelector('.task-panel-content').scrollWidth - panel.querySelector('.task-panel-content').clientWidth,
  };
});

/** Give the page up to 1 s, less than the app's own 4 s redraw, to reach a state. The assert after it says what is wrong. */
const settle = (page, state, arg) => page.waitForFunction(state, arg, { timeout: 1000 }).catch(() => {});

async function layout(browser, engine, size, kind) {
  const name = `${engine} ${size[0]} ${kind}`;
  const { page, context, errors } = await open(browser, size, CARDS[kind]);
  await page.waitForTimeout(300);
  const at = await read(page);
  if (out) await page.screenshot({ path: `${out}/${engine}-${size[0]}-${kind}.png` });
  const inView = (r, what) => assert.ok(r && r.height !== 0 && r.top >= 0 && r.bottom <= at.window.height + 0.5 && r.left >= 0 && r.right <= at.window.width + 0.5, `${name}: ${what} is in the window: ${JSON.stringify(r)}`);
  inView(at.title, 'the title'); inView(at.text, 'the text box'); inView(at.send, 'Send'); inView(at.compose, 'the message box'); inView(at.hint, 'the line naming the send key');
  const names = at.modes.map((m) => m.name);
  assert.ok(names.some((n) => /to talk/.test(n)) && names.includes('Speak') && names.includes('Send'), `${name}: ${names}`);
  for (const m of at.modes) assert.ok(m.left >= 0 && m.right <= at.window.width + 0.5 && m.bottom <= at.window.height + 0.5, `${name}: ${m.name} is in the window`);
  assert.deepEqual(at.scrollers, ['task-scroll'], `${name}: one part scrolls`);
  assert.ok(at.long && at.talk.top <= at.chat.top && at.talk.bottom >= at.chat.bottom - 2, `${name}: the chat fills the part that scrolls`);
  assert.ok(Math.abs(at.chat.top - at.head.bottom) <= 1 && Math.abs(at.compose.top - at.chat.bottom) <= 1, `${name}: which takes all the room between the title and the message box`);
  assert.ok(at.chat.height >= (size[0] === 'wide' ? 480 : 180), `${name}: room to read: ${at.chat.height}`);
  assert.ok(at.fromEnd <= 2, `${name}: opens at the newest message, ${at.fromEnd}px away`);
  assert.equal(at.priority, 1, `${name}: priority shows once, in the header or under it`);
  assert.ok(at.sideways <= 0, `${name}: nothing scrolls sideways`);
  await page.mouse.move((at.chat.left + at.chat.right) / 2, (at.chat.top + at.chat.bottom) / 2);
  await page.mouse.wheel(0, -400);
  await page.waitForFunction((top) => document.querySelector('.drawer .task-scroll').scrollTop < top - 100, at.top);
  await page.waitForTimeout(200);
  const up = await read(page);
  for (const part of ['title', 'compose']) assert.equal(up[part].top, at[part].top, `${name}: ${part} stays put while the chat scrolls`);
  assert.equal(up.panelTop, 0, `${name}: only that part scrolled`);
  const places = page.locator('.drawer .task-places');
  assert.equal(at.current, 'Chat', name);
  await places.getByRole('button', { name: 'Details' }).click();
  await page.waitForFunction(() => document.querySelector('.drawer .task-scroll').scrollTop === 0);
  await page.waitForTimeout(200);
  const details = await read(page);
  if (out) await page.screenshot({ path: `${out}/${engine}-${size[0]}-${kind}-details.png` });
  inView(details.state, 'the status row, at the details');
  if (size[2] > 700) { inView(details.arci, 'ARCI, at the details'); assert.ok(details.arci.bottom <= details.chat.bottom, `${name}: ARCI is above the message box`); }
  assert.deepEqual([details.top, details.current, details.compose.top], [0, 'Details', at.compose.top], `${name}: Details goes to the top, and stays`);
  await places.getByRole('button', { name: 'Chat' }).click();
  await page.waitForTimeout(200);
  const back = await read(page);
  assert.ok(back.fromEnd <= 2 && back.current === 'Chat', `${name}: Chat goes to the newest message, ${back.fromEnd}px away`);
  assert.deepEqual(errors, [], name);
  await context.close();
  return name;
}

/** The row under the title, the Blocked dialog by keyboard and by its pill, and ARCI folded: the
 *  message box stays in view throughout. */
async function states(browser, engine, size) {
  const name = `${engine} ${size[0]} states`;
  const { page, context, errors } = await open(browser, size, CARDS.blocked);
  const panel = page.locator('.drawer');
  const row = panel.locator('.task-state');
  const boxInView = async (when) => { const at = await read(page); assert.ok(at.compose.bottom <= at.window.height + 0.5 && at.send.top >= 0 && at.chat.height >= 90, `${name}: the box and chat are in view ${when}`); return at; };
  // Blocked, in an epic: the button is beside the status, and nothing about the block is inline.
  const button = row.getByRole('button', { name: 'Blocked', exact: true });
  assert.deepEqual([await button.count(), await row.locator('.task-status select').inputValue(), await panel.locator('.unblock').count()], [1, 'blocked', 0], name);
  assert.equal(await button.evaluate((b) => getComputedStyle(b).borderTopColor === getComputedStyle(b).color), true, `${name}: its stroke and words are the same red`);
  assert.match(await row.locator('.task-from').innerText(), /^From\s*epic-7k2/, name);
  await button.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'What blocks task-7k2.5' });
  await dialog.waitFor();
  assert.equal(await dialog.locator('.pill-id', { hasText: 'task-7k2.4' }).count(), 1, `${name}: the blocker is named once`);
  assert.match(await dialog.locator('.blockers li').innerText(), /task-7k2\.4[\s\S]*Detect when speech starts and stops/, name);
  const fits = await dialog.evaluate((d) => { const r = d.getBoundingClientRect(); return r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth && d.scrollWidth <= d.clientWidth; });
  assert.ok(fits, `${name}: the dialog fits the window`);
  if (out) await page.screenshot({ path: `${out}/${engine}-${size[0]}-blocked-dialog.png` });
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press(i % 3 ? 'Tab' : 'Shift+Tab');
    assert.ok(await dialog.evaluate((d) => d.contains(document.activeElement)), `${name}: Tab stays in the dialog`);
  }
  // A note longer than the window scrolls inside the card; the dialog, whose own press closes it, has no scrollbar.
  const long = await dialog.evaluate((d) => {
    const how = d.querySelector('.how'); const filler = document.createElement('p'); filler.style.height = '2000px'; how.after(filler);
    const card = d.firstElementChild; const r = d.getBoundingClientRect();
    const got = { fits: r.top >= 0 && r.bottom <= innerHeight, card: card.scrollHeight > card.clientHeight, dialog: d.scrollHeight > d.clientHeight };
    filler.remove();
    return got;
  });
  assert.deepEqual(long, { fits: true, card: true, dialog: false }, name);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual(await page.evaluate(() => [document.activeElement.className, document.querySelector('.drawer').dataset.card]), ['blocked-button', CARDS.blocked], `${name}: Escape gives focus back and leaves the card open`);
  // ARCI folds where it stands; the fold survives a redraw.
  const toggle = panel.locator('.arci-toggle');
  await toggle.focus();
  const before = await boxInView('with ARCI open');
  await page.keyboard.press('Enter');
  await panel.locator('.arci-row').first().waitFor({ state: 'detached' });
  const after = await boxInView('with ARCI folded');
  assert.ok(after.meta.height < before.meta.height - 20, `${name}: the details are shorter by its rows`);
  assert.ok(after.arci.top >= after.chat.top - 0.5 && after.arci.bottom <= after.chat.bottom + 0.5, `${name}: the folded heading is in view: ${JSON.stringify([after.arci, after.chat])}`);
  assert.deepEqual([await toggle.getAttribute('aria-expanded'), await page.evaluate(() => document.activeElement.className)], ['false', 'arci-toggle'], name);
  if (out) await page.screenshot({ path: `${out}/${engine}-${size[0]}-arci-folded.png` });
  await toggle.click();
  await panel.locator('.arci-row').first().waitFor();
  // The blocker's pill opens it, in place of the dialog.
  await button.click();
  await dialog.locator('.blockers .pill-id').click();
  await page.waitForFunction((id) => document.querySelector('.drawer')?.dataset.card === id && !document.querySelector('dialog[open]'), CARDS.task);
  assert.equal(await row.locator('.task-status select').inputValue(), 'in_progress', name);
  assert.equal(await row.locator('.blocked-button').count(), 0, name);
  // Opening a card reads it again, and the redraw as that lands replaces the row: a press it falls
  // within is lost.
  await page.waitForFunction(() => !document.querySelector('.drawer :is(.task-updating, .task-from-list)'));
  // The epic's pill opens the epic, which has no parent to name.
  await row.locator('.task-from .pill-id').click();
  await page.waitForFunction((id) => document.querySelector('.drawer')?.dataset.card === id, CARDS.epic);
  assert.equal(await row.locator('.task-from').count(), 0, name);
  assert.ok(await row.innerText(), `${name}: an epic says its status`);
  assert.deepEqual(errors, [], name);
  await context.close();
  return name;
}

/** The message box grows with what is typed. Then a new message arrives while someone reads further
 *  up, with words half typed. */
async function redraw(browser, engine) {
  const { page, context, errors } = await open(browser, SIZES[0], CARDS.task);
  const text = page.locator('.drawer .task-compose .vc-text');
  await text.click();
  // Before any message arrives, whose redraw would also put the chat back at its end.
  await page.waitForFunction(() => !document.querySelector('.drawer :is(.task-updating, .task-from-list)'));
  const small = await read(page);
  for (let i = 0; i < 4; i++) await page.keyboard.press('Shift+Enter');
  await settle(page, (height) => {
    const chat = document.querySelector('.drawer .task-scroll');
    return chat.clientHeight < height && chat.scrollHeight - chat.scrollTop - chat.clientHeight <= 2;
  }, small.chat.height - 20);
  const grown = await read(page);
  assert.ok(grown.chat.height < small.chat.height - 20, `${engine}: the box grows`);
  assert.ok(grown.fromEnd <= 2 && grown.send.bottom <= grown.window.height, `${engine}: the newest message and Send stay in view as the box grows`);
  await text.fill('');
  await page.keyboard.type('half a thought');
  await page.evaluate(() => { document.querySelector('.drawer .task-scroll').scrollTop = 900; window.__box = document.querySelector('.drawer .task-compose .vc-text'); });
  const arrive = (n) => page.evaluate(([project, card, n]) => {
    const key = `yoke-mock-thread-${project}`;
    localStorage.setItem(key, JSON.stringify([...JSON.parse(localStorage.getItem(key)), { type: 'sent', id: `01CARDCHATNEW${n}`, at: Date.now(), text: `re: ${card} one more`, to: project, label: 'AD' }]));
  }, [PROJECT, CARDS.task, n]);
  const lines = page.locator('.drawer .discussion-line');
  await arrive(1);
  await lines.nth(80).waitFor({ timeout: 20_000 });
  assert.equal((await read(page)).top, 900, `${engine}: a new message doesn't move the reader`);
  await page.keyboard.type(' goes on');
  assert.deepEqual(await page.evaluate(() => [window.__box.value, window.__box.isConnected, document.activeElement === window.__box]), ['half a thought goes on', true, true]);
  // At the newest message, the chat follows.
  await page.evaluate(() => { const c = document.querySelector('.drawer .task-scroll'); c.scrollTop = c.scrollHeight; });
  await arrive(2);
  await lines.nth(81).waitFor({ timeout: 20_000 });
  assert.ok((await read(page)).fromEnd <= 2, `${engine}: the chat follows a new message from its end`);
  assert.deepEqual(errors, []);
  await context.close();
  return `${engine} redraw`;
}

/** The talk key held, then Speak, in the card's box; the spoken words are posted about the card. */
async function voice(browser, engine, kind) {
  const { page, context, errors } = await open(browser, SIZES[0], CARDS[kind]);
  const box = page.locator('.drawer .task-compose');
  const talk = kind === 'task' ? /to talk/ : /^Speak$/;
  await box.locator('.vc-row button').filter({ hasText: talk }).click();
  const press = (type) => page.evaluate((type) => (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent(type, { key: 'Fn', code: 'Fn', bubbles: true })), type);
  if (kind === 'task') await press('keydown');
  await page.waitForFunction(() => /portrait/.test(document.querySelector('.drawer .task-compose .vc-field').textContent), null, { timeout: 30_000 });
  if (out) await page.screenshot({ path: `${out}/${engine}-voice-${kind}.png` });
  if (kind === 'task') await press('keyup');
  else await box.locator('.vc-send').click();
  await page.locator('.drawer .discussion-line.mine', { hasText: 'portrait' }).waitFor({ timeout: 20_000 });
  assert.equal(await page.locator('.drawer .task-compose .vc-text').evaluate((b) => b.value.trim()), '');
  assert.deepEqual(errors, []);
  await context.close();
  return `${engine} voice ${kind}`;
}

/** A taller window moves the row with the focused Blocked button beside the description: the card keeps to its newest message. */
async function taller(browser, engine) {
  const { page, context, errors } = await open(browser, ['low', 1280, 700], CARDS.blocked);
  await page.locator('.drawer .task-top .blocked-button').focus();
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.locator('.drawer .task-side .blocked-button').waitFor({ state: 'attached' });
  await page.waitForTimeout(500);
  assert.deepEqual(await page.evaluate(() => document.activeElement.className), 'blocked-button', `${engine}: the button keeps focus`);
  assert.ok((await read(page)).fromEnd <= 2, `${engine}: a taller window keeps the newest message in view`);
  assert.deepEqual(errors, []);
  await context.close();
  return `${engine} taller`;
}

/** A card opened while Speak is the saved mode doesn't listen until its box is used: pressing the
 *  Speak button, which WebKit doesn't focus, is enough. A canvas over the card stops it. */
async function saved(browser, engine) {
  const { page, context, errors } = await open(browser, SIZES[0], CARDS.task, 'speak');
  const listening = () => page.locator('.drawer .task-compose .vc-listen').textContent();
  await page.waitForTimeout(1500);
  assert.equal(await page.evaluate(() => window.__mic), false, `${engine}: the mic is closed`);
  assert.match(await listening(), /Click this box to talk here/, `${engine}: a card opened in Speak waits`);
  await page.locator('.drawer .task-compose .vc-row button', { hasText: /^Speak$/ }).click();
  await page.waitForFunction(() => window.__mic, null, { timeout: 20_000 });
  assert.doesNotMatch(await listening(), /Paused/, `${engine}: pressing Speak starts it`);
  await page.locator('.drawer .drawer-head').getByRole('button', { name: 'Canvas', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.drawer:has(.task-compose)')?.hidden && window.__mic === false, null, { timeout: 20_000 });
  assert.deepEqual(errors, []);
  await context.close();
  return `${engine} saved Speak`;
}

/** The card open beside the chat, both in Speak: a canvas over the card leaves the mic closed,
 *  rather than let the project chat hear what is said while drawing. */
async function beside(browser, engine) {
  const { page, context, errors } = await open(browser, SIZES[0], CARDS.task, 'speak');
  await page.evaluate(async ([project, card]) => {
    (await import('/src/app.ts')).setView('chat');
    (await import('/src/components/chatTaskPanel.ts')).openChatTask(project, card, null);
    (await import('/src/app.ts')).render();
  }, [PROJECT, CARDS.task]);
  await page.locator('main.chat .vc-text').first().waitFor();
  await page.locator('.drawer .task-compose .vc-row button', { hasText: /^Speak$/ }).click();
  await page.waitForFunction(() => window.__mic && !/Paused/.test(document.querySelector('.drawer .task-compose .vc-listen').textContent), null, { timeout: 20_000 });
  await page.locator('.drawer .drawer-head').getByRole('button', { name: 'Canvas', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.drawer:has(.task-compose)')?.hidden && window.__mic === false, null, { timeout: 20_000 });
  await page.waitForTimeout(1000);
  assert.equal(await page.evaluate(() => window.__mic), false, `${engine}: the chat beside it doesn't take the mic`);
  assert.deepEqual(errors, []);
  await context.close();
  return `${engine} beside the chat`;
}

/** Folding ARCI on a card that needs the person never takes its answer buttons, or the heading just
 *  pressed, out of view. */
async function needsYou(browser, engine, size) {
  const name = `${engine} ${size[0]} needs you`;
  const { page, context, errors } = await open(browser, size, CARDS.needs);
  if (size[0] === 'slim') {
    // As narrow as its edge can be dragged.
    await page.locator('.drawer .task-panel-resize').focus();
    for (let i = 0; i < 60; i++) await page.keyboard.press('ArrowRight');
    const width = await page.locator('.drawer').evaluate((d) => d.clientWidth);
    assert.ok(width <= 320, `${name}: the panel is slim: ${width}`);
  }
  const answers = () => page.evaluate(() => {
    const meta = document.querySelector('.drawer .task-scroll').getBoundingClientRect();
    return [...document.querySelectorAll('.drawer .unblock.needs-you button, .drawer .arci-toggle')]
      .filter((b) => { const r = b.getBoundingClientRect(); return r.height && r.top >= meta.top - 0.5 && r.bottom <= meta.bottom + 0.5; }).map((b) => b.textContent.trim());
  });
  const opened = await answers();
  assert.equal(await page.locator('.drawer .task-scroll').evaluate((s) => s.scrollTop), 0, `${name}: opens at what it needs`);
  const wide = ['wide', 'wide-low'].includes(size[0]);
  await settle(page, (wide) => document.querySelector('.drawer').hasAttribute('data-wide') === wide, wide);
  assert.equal(await page.locator('.drawer').evaluate((d) => d.hasAttribute('data-wide')), wide, `${name}: the properties are beside the description only with room for them`);
  // The shortest panels show only the start of this area as the card opens.
  if (['wide', 'narrow'].includes(size[0])) for (const part of ['Approve', 'ARCI']) assert.ok(opened.includes(part), `${name}: ${part} is in view: ${opened}`);
  // Focus scrolls the heading into view where it wasn't.
  await page.locator('.drawer .arci-toggle').focus();
  const before = await answers();
  await page.keyboard.press('Enter');
  await page.locator('.drawer .arci-row').first().waitFor({ state: 'detached' });
  const after = await answers();
  assert.deepEqual(before.filter((b) => !after.includes(b)), [], `${name}: what was in view stays with ARCI folded: ${after}`);
  assert.ok(after.includes('ARCI'), `${name}: the heading just pressed is in view: ${after}`);
  if (out) await page.screenshot({ path: `${out}/${engine}-${size[0]}-needs-you-folded.png` });
  await page.locator('.drawer .unblock.needs-you').getByRole('button', { name: 'Approve', exact: true }).focus();
  const reached = await answers();
  assert.ok(reached.includes('Approve'), `${name}: Approve can be reached with ARCI folded: ${reached}`);
  assert.deepEqual(errors, [], name);
  await context.close();
  return name;
}

/** A draft too long for a small window scrolls in the message box, which keeps Send and the line under it in the window. */
async function longDraft(browser, engine, kind) {
  const { page, context, errors } = await open(browser, ['small', 760, 520], CARDS[kind]);
  const box = page.locator('.drawer .task-compose');
  const text = box.locator('.vc-text');
  for (const mode of ['send', 'speak']) {
    await box.locator(`[data-mode="${mode}"]`).click();
    // What the mock's mic hears must not send the draft.
    if (mode === 'speak') await box.locator('.vc-toggle').click();
    await text.fill(Array.from({ length: 14 }, (_, i) => `line ${i + 1}`).join('\n'));
    for (const height of [560, 520]) {
      const name = `${engine} ${kind} long draft, ${mode}, ${height} high`;
      await page.setViewportSize({ width: 760, height });
      await page.waitForTimeout(500);
      const at = await read(page);
      assert.ok(at.hint.height >= 12 && at.hint.bottom <= height + 0.5 && at.send.bottom <= at.hint.top, `${name}: Send and the whole line under the box are in the window: ${JSON.stringify([at.send, at.hint])}`);
      await box.locator('.vc-send').click({ trial: true, timeout: 5000 });
      if (mode === 'speak') continue;
      await page.keyboard.type('!');
      assert.ok(await text.evaluate((el) => { const [line, view] = [getSelection().getRangeAt(0).getClientRects()[0], el.getBoundingClientRect()]; return line.top >= view.top - 0.5 && line.bottom <= view.bottom + 0.5; }), `${name}: the line being typed shows`);
    }
  }
  assert.deepEqual(errors, []);
  await context.close();
  return `${engine} long draft ${kind}`;
}

const engines = { chromium, webkit };
await Promise.all(Object.entries(engines).map(async ([engine, type]) => {
  const browser = await type.launch({ headless: true, ...(type === chromium && process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  try {
    const jobs = [
      ...SIZES.flatMap((size) => KINDS.map((kind) => () => layout(browser, engine, size, kind))),
      ...SIZES.map((size) => () => states(browser, engine, size)),
      ...[...SIZES, ['slim', 1280, 900]].map((size) => () => needsYou(browser, engine, size)),
      ...['task', 'epic', 'needs'].map((kind) => () => longDraft(browser, engine, kind)),
      () => redraw(browser, engine),
      () => saved(browser, engine),
      () => beside(browser, engine),
      () => taller(browser, engine),
      ...['task', 'epic'].map((kind) => () => voice(browser, engine, kind)),
    ];
    // Two at a time: each page keeps its own timers, and more slow each other.
    await Promise.all([0, 1].map(async () => { for (let job; (job = jobs.shift());) console.log('ok', await job()); }));
  } finally {
    await browser.close();
  }
}));
