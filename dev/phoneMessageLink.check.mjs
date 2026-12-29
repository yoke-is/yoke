// The iPhone app's real page opened by a message link (https://yoke.is/m/<project>/<message>), with a
// stand-in for its Rust core: at launch, while running, before the Mac answers, for a message older
// than the phone holds, which the Mac sends, for a message or project the Mac doesn't have, and with
// the demo open.
// python3 scripts/check-ui.py -- node dev/phoneMessageLink.check.mjs [OUT_DIR]
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, webkit } from 'playwright-core';

const url = new URL('/mobile.html', process.env.YOKE_MOCK_URL).href;
const out = process.argv[2];
if (out) await mkdir(out, { recursive: true });

/** In the page: answers `invoke` as src-tauri-ios does. `start` is what the launch finds. */
function core(start) {
  const at = Date.now() - 3600_000;
  const events = [];
  for (let i = 0; i < 20; i++) {
    events.push({ type: 'sent', id: `m${i}`, at: at + i * 60_000, text: `Where are we on bed ${i + 1}?`, to: 'p1', label: 'Garden plan', author: { name: 'Sam', role: 'host' } });
    events.push({ type: 'reply', id: `m${i}`, at: at + i * 60_000 + 30_000, file: `m${i}.1.md`, seq: 1, is_final: true, text: `Bed ${i + 1} is dug.` });
  }
  /** What only the Mac still has: a day older than the rest. */
  const old = [];
  for (let i = 0; i < 12; i++) old.push({ type: 'sent', id: `old${i}`, at: at - 86400_000 + i * 60_000, text: `Which seeds for row ${i + 1}?`, to: 'p1', label: 'Garden plan', author: { name: 'Sam', role: 'host' } });
  const full = { version: 2, projects: [{ id: 'p1', name: 'Garden plan', agents: [{}] }, { id: 'p2', name: 'Kitchen', agents: [] }], boards: {}, threads: { p1: events }, asks: [] };
  const mirror = start.answered ? full : { version: 1, projects: null, boards: {}, threads: {}, asks: [] };
  let link = start.link;
  /** The Mac's answer to the last ask, handed over once. */
  let answer = null;
  const on = {};
  const callbacks = [];
  const emit = (event, payload) => (on[event] ?? []).forEach((id) => callbacks[id]({ event, id: 0, payload }));
  window.core = {
    tap: (to) => { link = to; emit('message-link', null); },
    say: (text) => {
      full.version++;
      full.threads.p1.push({ type: 'posted', id: `o${full.version}`, at: Date.now(), file: `${full.version}.md`, text });
      emit('control', structuredClone(full));
    },
    found: () => {
      full.version++;
      full.projects.push({ id: 'p9', name: 'Orchard', agents: [] });
      full.threads.p9 = [{ type: 'posted', id: 'm1', at: Date.now(), file: 'm1.md', text: 'Prune in March?' }];
      emit('control', structuredClone(full));
    },
    link: (l) => emit('link', l),
    more: (id) => {
      full.version++;
      full.projects.push({ id, name: `Plot ${id}`, agents: [] });
      emit('control', structuredClone(full));
    },
    answer: () => emit('control', structuredClone(full)),
  };
  const answers = {
    account_state: () => ({ kind: 'signed_in', person: { sub: 'u1', name: 'Sam', email: 'sam@example.com' } }),
    link_state: () => (start.unpaired ? { kind: 'unpaired' } : { kind: 'connected', mac: 'studio' }),
    control_state: () => structuredClone(mirror),
    read_message: ({ project, message }) => {
      const has = project === 'p1' && old.some((e) => e.id === message);
      setTimeout(() => {
        const ack = { status: has ? 'found' : 'not_here' };
        answer = { state: 'acked', ack: has ? { ...ack, events: old } : ack };
        emit('control-command', { id: 'r1', state: { state: 'acked', ack } });
      }, 50);
      return 'r1';
    },
    command_state: () => { const a = answer; answer = null; return a; },
    drop_read: () => { answer = null; return null; },
    take_message_link: () => { const l = link; link = null; return l; },
    'plugin:app|version': () => '0.1.0',
    'plugin:event|listen': ({ event, handler }) => ((on[event] ??= []).push(handler), handler),
  };
  window.__TAURI_INTERNALS__ = { transformCallback: (f) => callbacks.push(f) - 1, invoke: async (cmd, args) => answers[cmd]?.(args) ?? null };
}

for (const [engine, type] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await type.launch();
  const launch = async (start) => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true });
    page.on('pageerror', (e) => { throw e; });
    await page.addInitScript(core, start);
    await page.goto(url);
    return page;
  };
  const shot = async (page, name) => out && page.screenshot({ path: `${out}/${engine}-${name}.png` });
  /** The linked line, all of it between the header and the text box. */
  const inView = async (page, text) => {
    const line = page.locator('.line.linked');
    await line.waitFor();
    assert.match(await line.textContent(), text);
    const [l, list] = [await line.boundingBox(), await page.locator('.chat-page').boundingBox()];
    assert.ok(l.y >= list.y && l.y + l.height <= list.y + list.height, `${text} is in view`);
  };

  let page = await launch({ answered: true, link: { project: 'p1', message: 'm4' } });
  await inView(page, /Bed 5 is dug\./);
  await page.getByRole('textbox', { name: 'Message' }).waitFor();
  await shot(page, 'opened');
  await page.evaluate(() => window.core.tap({ project: 'p1', message: 'm0' }));
  await page.getByText('Bed 1 is dug.').and(page.locator('.linked *')).first().waitFor();
  await inView(page, /Bed 1 is dug\./);
  await page.evaluate(() => window.core.tap({ project: 'p1', message: 'old6' }));
  await page.getByText('Which seeds for row 7?').and(page.locator('.linked *')).first().waitFor();
  await inView(page, /Which seeds for row 7\?/);
  assert.ok(await page.locator('.chat-note').isHidden(), 'found, so nothing says it is missing');
  await shot(page, 'older');
  // Where the older ones end and the latest begin, the chat says some may be missing.
  const gap = page.locator('.chat-gap');
  assert.deepEqual(await gap.evaluate((el) => [el.previousElementSibling, el.nextElementSibling].map((l) => l.querySelector('.bubble').textContent)), ['Which seeds for row 12?', 'Where are we on bed 1?']);
  await gap.scrollIntoViewIfNeeded();
  await shot(page, 'older-gap');
  await page.evaluate(() => window.core.tap({ project: 'p1', message: 'gone' }));
  await page.getByText("studio can't show that message here.").waitFor();
  assert.equal(await page.locator('.linked').count(), 0);
  await shot(page, 'not-here');
  await page.evaluate(() => window.core.tap({ project: 'p9', message: 'm1' }));
  await page.getByText("That message is in a project that isn't in Yoke on studio.").waitFor();
  await shot(page, 'no-project');
  await page.evaluate(() => window.core.found());
  await inView(page, /Prune in March\?/);
  await page.getByRole('button', { name: 'Projects' }).tap();

  // The newest message: what comes after it is followed.
  await page.evaluate(() => window.core.tap({ project: 'p1', message: 'm19' }));
  await inView(page, /Bed 20 is dug\./);
  await page.evaluate(() => { for (let i = 0; i < 6; i++) window.core.say(`Rain, day ${i + 1}.`); });
  await page.getByText('Rain, day 6.').waitFor();
  assert.ok(await page.locator('.chat-page').evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight) < 2, 'follows the messages after it');
  await page.getByRole('button', { name: 'Projects' }).tap();

  await page.evaluate(() => window.core.tap({ project: 'p8', message: 'm1' }));
  await page.getByText("That message is in a project that isn't in Yoke on studio.").waitFor();
  await page.getByRole('button', { name: 'Kitchen' }).tap();
  await page.getByText('No messages yet').waitFor();
  await page.getByRole('button', { name: 'Projects' }).tap();
  assert.equal(await page.locator('.opening').count(), 0, 'the note goes once they open something else');

  // Told the project isn't there, they go to another tab: a list that has it later doesn't pull them back.
  await page.evaluate(() => window.core.tap({ project: 'p7', message: 'm1' }));
  await page.getByText("That message is in a project that isn't in Yoke on studio.").waitFor();
  await page.evaluate(() => window.core.link({ kind: 'offline', mac: 'studio' }));
  await page.getByRole('button', { name: 'Settings' }).tap();
  await page.evaluate(() => { window.core.link({ kind: 'connected', mac: 'studio' }); window.core.more('p7'); });
  await page.getByRole('heading', { name: 'Your Mac' }).waitFor();
  assert.equal(await page.locator('.chat').count(), 0, 'still on Settings');

  // A search left behind by another link doesn't come back with the chat.
  await page.evaluate(() => window.core.tap({ project: 'p1', message: 'gone' }));
  await page.locator('.chat-note').getByText('message').waitFor();
  await page.evaluate(() => window.core.tap({ project: 'p8', message: 'm1' }));
  await page.locator('.opening').waitFor();
  await page.getByRole('button', { name: 'Garden plan' }).tap();
  await page.getByText('Rain, day 6.').waitFor();
  assert.ok(await page.locator('.chat-note').isHidden(), 'no note about the earlier link');
  await page.close();

  page = await launch({ answered: false, link: { project: 'p1', message: 'm4' } });
  await page.getByText('That message opens here once studio answers.').waitFor();
  await shot(page, 'waiting');
  await page.evaluate(() => window.core.answer());
  await inView(page, /Bed 5 is dug\./);
  await page.close();

  // Tapped while the demo is open on a phone with no Mac: the demo gives way to what the link waits for.
  page = await launch({ unpaired: true, answered: false, link: null });
  await page.getByRole('button', { name: 'Try a demo' }).tap();
  await page.getByRole('button', { name: 'Try a demo' }).waitFor({ state: 'detached' });
  await page.evaluate(() => window.core.tap({ project: 'p1', message: 'm4' }));
  await page.getByText("To open that message, pair this phone with the Mac it's on.").waitFor();
  await shot(page, 'from-demo');
  await browser.close();
  console.log(`${engine}: ok`);
}
