// The iPhone app's real page (mobile.html) with a stand-in for its Rust core: open a project, read
// its chat, send a message, keep typing while messages come in, and talk.
// python3 scripts/check-ui.py -- node dev/phoneChat.check.mjs [OUT_DIR]
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, webkit } from 'playwright-core';

const url = new URL('/mobile.html', process.env.YOKE_MOCK_URL).href;
const out = process.argv[2];
if (out) await mkdir(out, { recursive: true });

/** In the page: answers `invoke` as src-tauri-ios does, and `core.emit` sends what it would. */
function core() {
  const at = Date.now() - 3600_000;
  const events = [];
  const answer = '**Two beds are ready.** Still to do:\n\n- order seeds from `rows.csv`\n- ask Ann about the [plan](https://example.com/garden/plan)\n\n| Bed | Ready |\n|---|---|\n| North | Yes |\n| South, by the long fence | Yes |';
  for (let i = 0; i < 12; i++) {
    events.push({ type: 'sent', id: `m${i}`, at: at + i * 60_000, text: `Where are we on bed ${i + 1}?`, to: 'p1', label: 'Garden plan', author: { name: 'Sam', role: 'host' } });
    events.push({ type: 'reply', id: `m${i}`, at: at + i * 60_000 + 30_000, file: `m${i}.1.md`, seq: 1, is_final: true, text: i === 11 ? answer : 'On it.' });
  }
  const mirror = { version: 1, projects: [{ id: 'p1', name: 'Garden plan', agents: [{}, {}] }, { id: 'p2', name: 'A project whose name is far too long for one line of a phone', agents: [] }], boards: {}, threads: { p1: events }, asks: [] };
  const on = {};
  const callbacks = [];
  window.core = {
    calls: [],
    emit: (event, payload) => (on[event] ?? []).forEach((id) => callbacks[id]({ event, id: 0, payload })),
    say: (e) => {
      mirror.version++;
      mirror.threads.p1.push(e);
      window.core.emit('control', structuredClone(mirror));
    },
  };
  const answers = {
    account_state: () => ({ kind: 'signed_in', person: { sub: 'u1', name: 'Sam', email: 'sam@example.com' } }),
    link_state: () => ({ kind: 'connected', mac: 'studio' }),
    control_state: () => structuredClone(mirror),
    send_message: () => `c${window.core.calls.length}`,
    command_state: () => ({ state: 'queued' }),
    'plugin:yoke-voice|start': ({ onHeard }) => {
      window.core.hear = (text) => { window.core.heard = text; onHeard.onmessage({ kind: 'words', text }); };
      window.core.heard = '';
    },
    'plugin:yoke-voice|stop': () => ({ text: window.core.heard, interrupted: false }),
    'plugin:yoke-voice|speak': () => new Promise((r) => { window.core.readDone = r; }),
    'plugin:app|version': () => '0.1.0',
    'plugin:event|listen': ({ event, handler }) => ((on[event] ??= []).push(handler), handler),
  };
  window.__TAURI_INTERNALS__ = {
    transformCallback: (f) => callbacks.push(f) - 1,
    invoke: async (cmd, args) => {
      window.core.calls.push([cmd, args]);
      return answers[cmd]?.(args) ?? null;
    },
  };
}

for (const [engine, type] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await type.launch();
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true });
  page.on('pageerror', (e) => { throw e; });
  await page.addInitScript(core);
  await page.goto(url);
  const shot = async (name) => out && page.screenshot({ path: `${out}/${engine}-${name}.png` });
  const fits = async (what) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 390 && document.querySelector('.phone-page').scrollWidth <= 390), `${what} fits the phone's width`);
  const list = page.locator('.chat-page');
  const fromEnd = () => list.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  const box = page.getByRole('textbox', { name: 'Message' });

  await page.getByRole('button', { name: 'Garden plan' }).tap();
  await page.getByText('Two beds are ready.').waitFor();
  assert.ok(await fromEnd() < 2, 'opens at the newest message');
  await fits('the chat');
  assert.equal(await page.getByRole('button', { name: 'Stop' }).count(), 1, 'Stop is here too');
  await shot('chat');

  await box.tap();
  await box.pressSequentially('Order the se');
  await page.evaluate(() => window.core.say({ type: 'posted', id: 'o1', at: Date.now(), file: 'a.md', text: 'The rain has stopped.' }));
  await page.getByText('The rain has stopped.').waitFor();
  assert.ok(await fromEnd() < 2, 'follows new messages');
  await box.pressSequentially('eds');
  assert.equal(await box.inputValue(), 'Order the seeds', 'typing goes on while a message comes in');
  await page.getByRole('button', { name: 'Send', exact: true }).tap();
  await page.getByText('Waiting to reach studio').waitFor();
  assert.equal(await box.evaluate((el) => el === document.activeElement), true, 'the keyboard stays up after Send');
  const [, args] = await page.evaluate(() => window.core.calls.find(([c]) => c === 'send_message'));
  assert.deepEqual(args, { project: 'p1', text: 'Order the seeds' });
  await shot('sending');
  const id = await page.evaluate(() => `c${window.core.calls.findIndex(([c]) => c === 'send_message') + 1}`);
  await page.evaluate((id) => window.core.emit('control-command', { id, state: { state: 'sent' } }), id);
  await page.getByText("Sent. studio hasn't picked it up yet").waitFor();
  await page.evaluate((id) => window.core.emit('control-command', { id, state: { state: 'acked', ack: { status: 'done' } } }), id);
  await page.evaluate(() => window.core.say({ type: 'sent', id: 'n1', at: Date.now(), text: 'Order the seeds', to: 'p1', label: 'Garden plan', author: { name: 'Sam', role: 'host' } }));
  await page.getByText('Delivered').waitFor({ state: 'detached' });
  assert.equal(await page.getByText('Order the seeds').count(), 1, 'shown once');
  // The Mac has it, and the first word on it comes as an ordinary message.
  const asked = page.locator('.line.mine').filter({ hasText: 'Order the seeds' });
  assert.equal((await asked.locator('.received').innerText()).trim(), 'Received');
  await page.evaluate(() => window.core.say({ type: 'reply', id: 'n1', at: Date.now(), file: 'front-n1', seq: null, is_final: false, text: "I'm passing the seed order to a researcher now." }));
  await page.getByText("I'm passing the seed order").waitFor();
  assert.equal(await asked.locator('.received').count(), 1);
  await fits('Received');
  await shot('received');

  // The keyboard takes about the bottom 336 px. A browser here has none, so the page is told of one.
  const settled = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const keyboard = async (up) => {
    await page.evaluate((up) => {
      Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => window.innerHeight - (up ? 336 : 0) });
      window.visualViewport.dispatchEvent(new Event('resize'));
    }, up);
    await settled();
  };
  await keyboard(true);
  await page.waitForFunction(() => { const el = document.querySelector('.chat-page'); return el.scrollHeight - el.scrollTop - el.clientHeight < 2; });
  const above = await box.boundingBox();
  assert.ok(above.y + above.height <= 844 - 336, 'the text box is above the keyboard');
  await shot('keyboard');
  await box.fill('one\ntwo\nthree\nfour\nfive');
  await page.waitForFunction(() => { const el = document.querySelector('.chat-page'); return el.scrollHeight - el.scrollTop - el.clientHeight < 2; });
  await box.fill('');
  await keyboard(false);

  // A scroll still to be told of when the keyboard opens isn't the person reading back.
  await page.evaluate(() => {
    const el = document.querySelector('.chat-page');
    el.scrollTop -= 20;
    Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => window.innerHeight - 336 });
    window.visualViewport.dispatchEvent(new Event('resize'));
  });
  await settled();
  assert.ok(await fromEnd() < 2, 'a late scroll event keeps the newest message in view');
  // Reading back a little over the keyboard: closing it shows the newest message again, and the list follows.
  await list.evaluate((el) => { el.scrollTop -= 200; });
  await settled();
  await keyboard(false);
  await page.evaluate(() => window.core.say({ type: 'posted', id: 'o3', at: Date.now(), file: 'c.md', text: 'Back in view.' }));
  await page.getByText('Back in view.').waitFor();
  assert.ok(await fromEnd() < 2, 'follows again once the newest message is back in view');

  await list.evaluate((el) => { el.scrollTop = 0; });
  await settled();
  await page.evaluate(() => window.core.say({ type: 'posted', id: 'o2', at: Date.now(), file: 'b.md', text: 'One more thing.' }));
  await page.getByText('One more thing.').waitFor({ state: 'attached' });
  assert.equal(await list.evaluate((el) => el.scrollTop), 0, 'someone reading back is left there');

  await box.fill('');
  const voiced = () => page.evaluate(() => window.core.calls.map(([c]) => c).filter((c) => c.startsWith('plugin:yoke-voice|')).map((c) => c.split('|')[1]));
  const texts = () => page.evaluate(() => window.core.calls.filter(([c]) => c === 'send_message').map(([, a]) => a.text));
  const talk = page.getByRole('button', { name: 'Push to Talk' });
  const at = await talk.boundingBox();
  await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
  await page.mouse.down();
  await page.getByText('Let go to send').waitFor();
  await page.waitForTimeout(350);
  await page.evaluate(() => window.core.hear('Water the north bed'));
  await page.locator('.chat-heard', { hasText: 'Water the north bed' }).waitFor();
  await fits('talking');
  await shot('talking');
  // The finger slides off the button: letting go there still sends.
  await page.mouse.move(20, 300);
  await page.mouse.up();
  await page.locator('.line.mine', { hasText: 'Water the north bed' }).waitFor();
  assert.equal((await texts()).at(-1), 'Water the north bed');
  assert.deepEqual(await voiced(), ['start', 'stop']);

  await page.getByRole('button', { name: 'Speak' }).tap();
  await page.getByText('Pause to send').waitFor();
  await page.evaluate(() => window.core.hear('And the south one'));
  await page.locator('.line.mine', { hasText: 'And the south one' }).waitFor({ timeout: 5000 });
  await page.getByText('Pause to send').waitFor();
  await page.evaluate(() => window.core.say({ type: 'posted', id: 'o4', at: Date.now(), file: 'd.md', text: 'Both are watered.' }));
  await page.getByText('Reading the reply aloud').waitFor();
  await shot('speak');
  assert.deepEqual(await voiced(), ['start', 'stop', 'start', 'stop', 'start', 'cancel', 'speak'], 'the mic is closed before a reply is read');
  await page.evaluate(() => window.core.readDone());
  await page.getByText('Pause to send').waitFor();
  const buttons = await page.locator('.chat-buttons button').evaluateAll((bs) => bs.map((b) => [b.textContent, b.scrollWidth <= b.clientWidth && b.offsetHeight >= 44]));
  assert.deepEqual(buttons, [['Send', true], ['Push to Talk', true], ['Speak', true], ['Video', true]], 'four buttons, in order, none cut off');

  await box.fill('one\ntwo\nthree\nfour\nfive\nsix\nseven\neight');
  const send = await page.getByRole('button', { name: 'Send', exact: true }).boundingBox();
  assert.ok(send.y + send.height <= 844 && send.height >= 44, 'Send stays on the page and is easy to tap');
  await page.getByRole('button', { name: 'Projects' }).tap();
  assert.equal((await voiced()).at(-1), 'cancel', 'leaving the chat closes the mic');
  await page.getByRole('button', { name: 'A project whose name' }).tap();
  await page.getByText('No messages yet').waitFor();
  assert.equal(await box.inputValue(), '', "another project's draft stays with it");
  await fits('a long project name');
  await shot('empty');
  await browser.close();
  console.log(`${engine}: ok`);
}
