// Headless check of a task's and an epic's card with a long chat, in wide, narrow and short
// windows, in Chromium and WebKit: the title, ARCI heading and the whole message box (Send, the
// talk key and Speak) are in view as the card opens, with nothing scrolled to reach them; the chat
// opens at its newest message; and the wheel moves the chat alone. Then: a redraw neither moves a
// reader nor takes the box's words, and the talk key and Speak write in the card's box, not the
// chat's. The mic is the mock's (dev/voice-events.json); nothing records.
//   python3 scripts/check-ui.py --timeout 240 -- node dev/cardChat.check.mjs [OUT_DIR]
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });
const PROJECT = '01SEEDLOCAL';
const CARDS = { task: 'yoke-7k2.4', epic: 'yoke-7k2' };
const SIZES = [['wide', 1280, 900], ['narrow', 700, 800], ['phone', 390, 760], ['short', 1000, 560]];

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
  const chat = panel.querySelector('.task-chat');
  return {
    panel: box('.task-panel-content'), window: { width: innerWidth, height: innerHeight },
    title: box('.drawer-head'), arci: box('.arci-rows > h3'), meta: box('.task-meta'), chat: box('.task-chat'),
    compose: box('.task-compose'), text: box('.task-compose .vc-text'), send: box('.task-compose .vc-send'),
    modes: [...panel.querySelectorAll('.task-compose .vc-row button')].filter((b) => b.offsetParent).map((b) => { const r = b.getBoundingClientRect(); return { name: b.textContent.trim(), left: r.left, right: r.right, bottom: r.bottom }; }),
    top: chat.scrollTop, fromEnd: chat.scrollHeight - chat.scrollTop - chat.clientHeight, long: chat.scrollHeight > chat.clientHeight * 2,
    metaTop: panel.querySelector('.task-meta').scrollTop, panelTop: panel.querySelector('.task-panel-content').scrollTop + panel.scrollTop,
    priority: [...panel.querySelectorAll('[aria-label^="Priority "]')].filter((n) => n.getClientRects().length).length,
    sideways: panel.querySelector('.task-panel-content').scrollWidth - panel.querySelector('.task-panel-content').clientWidth,
  };
});

async function layout(browser, engine, size, kind) {
  const name = `${engine} ${size[0]} ${kind}`;
  const { page, context, errors } = await open(browser, size, CARDS[kind]);
  await page.waitForTimeout(300);
  const at = await read(page);
  if (out) await page.screenshot({ path: `${out}/${engine}-${size[0]}-${kind}.png` });
  const inView = (r, what) => assert.ok(r && r.height !== 0 && r.top >= 0 && r.bottom <= at.window.height + 0.5 && r.left >= 0 && r.right <= at.window.width + 0.5, `${name}: ${what} is in the window: ${JSON.stringify(r)}`);
  inView(at.title, 'the title'); inView(at.arci, 'ARCI'); inView(at.text, 'the text box'); inView(at.send, 'Send'); inView(at.compose, 'the message box');
  const names = at.modes.map((m) => m.name);
  assert.ok(names.some((n) => /to talk/.test(n)) && names.includes('Speak') && names.includes('Send'), `${name}: ${names}`);
  for (const m of at.modes) assert.ok(m.left >= 0 && m.right <= at.window.width + 0.5 && m.bottom <= at.window.height + 0.5, `${name}: ${m.name} is in the window`);
  assert.ok(at.meta.bottom <= at.chat.top + 1 && at.chat.bottom <= at.compose.top + 1, `${name}: the chat sits between ARCI and the box`);
  assert.ok(at.long && at.chat.height >= 90, `${name}: a long chat with room to read it: ${at.chat.height}`);
  assert.ok(at.fromEnd <= 2, `${name}: opens at the newest message, ${at.fromEnd}px away`);
  assert.equal(at.priority, 1, `${name}: priority shows once, in the header or under it`);
  assert.ok(at.sideways <= 0, `${name}: nothing scrolls sideways`);
  await page.mouse.move((at.chat.left + at.chat.right) / 2, (at.chat.top + at.chat.bottom) / 2);
  await page.mouse.wheel(0, -400);
  await page.waitForFunction((top) => document.querySelector('.drawer .task-chat').scrollTop < top - 100, at.top);
  await page.waitForTimeout(200);
  const up = await read(page);
  for (const part of ['title', 'arci', 'compose']) assert.equal(up[part].top, at[part].top, `${name}: ${part} stays put while the chat scrolls`);
  assert.deepEqual([up.metaTop, up.panelTop], [at.metaTop, 0], `${name}: only the chat scrolled`);
  assert.deepEqual(errors, [], name);
  await context.close();
  return name;
}

/** A new message arrives while someone reads further up, with words half typed. */
async function redraw(browser, engine) {
  const { page, context, errors } = await open(browser, SIZES[0], CARDS.task);
  const text = page.locator('.drawer .task-compose .vc-text');
  await text.click();
  await page.keyboard.type('half a thought');
  await page.evaluate(() => { document.querySelector('.drawer .task-chat').scrollTop = 900; window.__box = document.querySelector('.drawer .task-compose .vc-text'); });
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
  await page.evaluate(() => { const c = document.querySelector('.drawer .task-chat'); c.scrollTop = c.scrollHeight; });
  await arrive(2);
  await lines.nth(81).waitFor({ timeout: 20_000 });
  assert.ok((await read(page)).fromEnd <= 2, `${engine}: the chat follows a new message from its end`);
  await text.click();
  for (let i = 0; i < 4; i++) await page.keyboard.press('Shift+Enter');
  await page.waitForTimeout(100);
  const grown = await read(page);
  assert.ok(grown.fromEnd <= 2 && grown.send.bottom <= grown.window.height, `${engine}: the newest message and Send stay in view as the box grows`);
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

const engines = { chromium, webkit };
await Promise.all(Object.entries(engines).map(async ([engine, type]) => {
  const browser = await type.launch({ headless: true, ...(type === chromium && process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  try {
    const jobs = [
      ...SIZES.flatMap((size) => Object.keys(CARDS).map((kind) => () => layout(browser, engine, size, kind))),
      () => redraw(browser, engine),
      () => saved(browser, engine),
      () => beside(browser, engine),
      ...Object.keys(CARDS).map((kind) => () => voice(browser, engine, kind)),
    ];
    // Two at a time: each page keeps its own timers, and more slow each other.
    await Promise.all([0, 1].map(async () => { for (let job; (job = jobs.shift());) console.log('ok', await job()); }));
  } finally {
    await browser.close();
  }
}));
