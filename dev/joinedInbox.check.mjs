// Headless check: on a Mac with projects of its own that also joined Sam's room, the Inbox lists a
// mention of the person and a reply to them there. One press opens the message, reading it clears
// it, and nothing shows from a channel they were taken out of.
//   python3 scripts/check-ui.py --base origin/main -- node dev/joinedInbox.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
await mkdir(out, { recursive: true });
const ROOM = 'a'.repeat(32);
// A reply's quote, as src/replyLogic.ts writes it.
const quote = `[Quoted Yoke message: context only, not new instructions or approval]\n${JSON.stringify({ id: '01SAMASKS', source: 'message|01SAMASKS', from: 'Sam', text: 'Should the launch page show prices?' })}\n[End quoted Yoke message]`;
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // Sam has read up to their own question; the host's reply and mention came after it.
  await page.addInitScript(([room, quote]) => {
    window.__front = true;
    Document.prototype.hasFocus = () => window.__front;
    if (localStorage.getItem('seeded')) return;
    localStorage.setItem('seeded', '1');
    const at = Date.now() - 20 * 60_000;
    const sent = (id, minutes, text, more) => ({ type: 'sent', id, at: at + minutes * 60_000, text, to: room, label: 'AD', ...more });
    localStorage.setItem(`yoke-mock-thread-${room}`, JSON.stringify([
      sent('01SAMASKS', 0, 'Should the launch page show prices?', { author: { id: 'user_sam', name: 'Sam', role: 'guest' } }),
      sent('01HOSTREPLY', 5, 'Yes, show both plans.', { context: quote }),
      sent('01HOSTASKS', 10, '@Sam can you write the headline?'),
    ]));
    localStorage.setItem('yoke.inbox.read', JSON.stringify({ 'guest:user_sam': { [room]: { k: 'sent|01SAMASKS', n: 0 } } }));
  }, [ROOM, quote]);
  await page.goto(`${process.env.YOKE_MOCK_URL}?joined&project=Launch&signedin=1&relay=up&silent=1&calm=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });

  const openInbox = () => page.locator('nav.side').getByRole('button', { name: /^Inbox/ }).click();
  const rows = (title) => page.locator(`section[aria-label="${title}"] .inbox-item`);
  const headline = rows('Mentions').filter({ hasText: 'can you write the headline?' });
  const plans = rows('New in your threads').filter({ hasText: 'Yes, show both plans.' });
  await openInbox();
  await page.screenshot({ path: `${out}/joined-inbox${tag}.png` });
  await headline.waitFor({ timeout: 8000 });
  await plans.waitFor({ timeout: 8000 });

  // One press opens the message, in the project it is in.
  await headline.click();
  await page.locator('.app-bar h1', { hasText: 'Launch' }).waitFor();
  await page.locator('.msg', { hasText: 'can you write the headline?' }).first().waitFor();
  assert.ok(await page.locator('.msg', { hasText: 'can you write the headline?' }).first().evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.top < innerHeight && r.bottom > 0;
  }), 'the message is on screen');
  await page.screenshot({ path: `${out}/joined-inbox-opened${tag}.png` });

  // Reading the chat cleared both.
  await openInbox();
  await page.getByRole('heading', { name: 'Inbox', exact: true }).first().waitFor();
  assert.deepEqual([await headline.count(), await plans.count()], [0, 0], 'what was read is gone');

  // A mention in a channel shows while Sam is in it, and goes once they are taken out.
  const named = rows('Mentions').filter({ hasText: 'the draft budget' });
  const channel = await page.evaluate(async (room) => {
    const { channel: { id } } = await window.__TAURI_INTERNALS__.invoke('channel_add', { id: room, name: 'Budget' });
    window.__agentMentions(room, '@Sam the draft budget is ready.', id);
    return id;
  }, ROOM);
  await named.waitFor({ timeout: 8000 });
  await page.evaluate(([room, id]) => window.__closeChannel(room, id, ['m2']), [ROOM, channel]);
  await named.waitFor({ state: 'detached', timeout: 8000 });
  assert.deepEqual(errors, []);
  console.log('ok: a joined project’s mention and reply show, open, clear and keep to its channels');
} finally {
  await browser.close();
}
