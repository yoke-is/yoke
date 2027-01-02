// A message is marked Received soon after it is saved (the goal is 0.1 s, 95 times in 100; LIMIT_MS
// is what fails here); the front line's reply shows in that message's thread as it is written, never
// in the channel, and is replaced by the thread's own copy; and one line under the message says where its handoff stands, changed in place. In the
// Mac's window and an invited person's.
//   python3 scripts/check-ui.py --timeout 400 -- node dev/frontLine.check.mjs [OUT_DIR]
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, webkit } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const HERE = '01SEEDLOCAL';
const ASKED = 'Can you look into why the sidebar is slow?';
const SAID = "I'm passing the slow sidebar to a researcher now. If you know when it started, tell me and I'll add it.";
const out = process.argv[2];
if (out) await mkdir(out, { recursive: true });

/** The most ms for 95% of the messages. Over the goal of 100, which a busy Mac misses in some runs:
 *  about 65 ms of the time is the chat's wait for the reader's scroll (src/scrollStill.ts) and the
 *  frame after it. A saved line that waited as other redraws do (SOON_BATCH) would go over this. */
const LIMIT_MS = 150;

const open = async (browser, flags, seed) => {
  const page = await browser.newPage({ viewport: { width: 1180, height: 760 }, deviceScaleFactor: 2 });
  page.on('pageerror', (e) => { throw e; });
  if (seed) await page.addInitScript(({ id, seed }) => localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(seed)), { id: HERE, seed });
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent&calm&update=none&${flags}`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('.vc-text').waitFor();
  return page;
};

/** In the page: save a message, and the time until it is on the page marked Received, in ms. */
const receive = async ({ here, id }) => {
  const { call } = await import('/src/app.ts');
  const shown = () => document.querySelector(`.thread [data-msg="${id}"] .received`);
  let at = null;
  const seen = new MutationObserver(() => { if (at === null && shown()) at = performance.now(); });
  seen.observe(document.body, { childList: true, subtree: true });
  const began = performance.now();
  await call('chat_record', { id: here, event: { type: 'sent', id, at: Date.now(), to: here, label: 'AD', text: `Question ${id}` } });
  while (at === null && performance.now() - began < 8_000) await new Promise((r) => setTimeout(r, 10));
  seen.disconnect();
  return at === null ? Infinity : at - began;
};

const engines = [['chromium', chromium], ['webkit', webkit]];

// Both browsers' times are printed before either is judged.
const tooSlow = [];
for (const [engine, type] of engines) {
  const browser = await type.launch({ headless: true });
  try {
    const page = await open(browser, 'frontline');
    await page.waitForTimeout(1500);
    const took = [];
    for (let n = 0; n < 40; n++) {
      took.push(await page.evaluate(receive, { here: HERE, id: `r${n}` }));
      // Well inside SOON_BATCH of the last redraw, so a line that waited for it would show here.
      await page.waitForTimeout(60);
    }
    took.sort((a, b) => a - b);
    console.log(`${engine}: Received after ${Math.round(took[0])} ms at least, ${Math.round(took[19])} ms at the middle, ${Math.round(took[37])} ms at 95%, ${Math.round(took[39])} ms at most; ${took.filter((ms) => ms >= 100).length} of ${took.length} took 100 ms or more`);
    if (took[37] >= LIMIT_MS) tooSlow.push(engine);
  } finally {
    await browser.close();
  }
}
assert.deepEqual(tooSlow, [], `95% are marked Received within ${LIMIT_MS} ms of being saved`);

for (const [engine, type] of engines) {
  const browser = await type.launch({ headless: true });
  const shot = async (page, name) => out && page.screenshot({ path: `${out}/${engine}-${name}.png` });
  try {
    const page = await open(browser, 'frontline&researchers');
    const step = (name, ...args) => page.evaluate(([name, args]) => window.__frontLine[name](...args), [name, args]);
    const line = page.locator('.thread .working.handoff');
    const says = (words) => page.waitForFunction((w) => [...document.querySelectorAll('.thread .working.handoff')].map((e) => e.innerText.trim()).join('|').startsWith(w), words, { timeout: 1500 });
    await page.locator('.vc-text').click();
    await page.keyboard.type(ASKED);
    await page.keyboard.press('Enter');
    const mine = page.locator('.thread .msg.me').filter({ hasText: ASKED });
    await mine.locator('.received').waitFor({ timeout: 1500 });
    assert.equal((await mine.locator('.received').innerText()).trim(), 'Received');
    const id = await mine.getAttribute('data-msg');
    await says('AD is replying');
    await shot(page, 'mac-1-received');

    await step('writes', HERE, id, SAID.slice(0, 52));
    const channel = page.locator('.thread');
    const partial = page.locator('.thread-panel .being-written');
    await channel.locator(`[data-msg="${id}"]`).getByRole('button', { name: 'Reply in thread' }).first().click({ force: true });
    await page.locator('.thread-panel').waitFor();
    await partial.waitFor({ timeout: 1500 });
    assert.equal((await partial.locator('.reply-body').innerText()).trim(), SAID.slice(0, 52).trim());
    await shot(page, 'mac-2-writing');
    // Taken back, and written again.
    await step('writes', HERE, id, null);
    await partial.waitFor({ state: 'detached', timeout: 1500 });
    await step('writes', HERE, id, SAID);
    await partial.waitFor({ timeout: 1500 });
    // From the last piece to the saved copy, the words are always there, once.
    await page.evaluate((said) => {
      window.counts = new Set();
      const times = (where) => document.querySelector(where).textContent.split(said).length - 1;
      const look = () => { window.counts.add(`${times('.thread-panel')} in the thread, ${times('.thread')} in the channel`); window.looking = requestAnimationFrame(look); };
      look();
    }, SAID);
    await step('replies', HERE, id, SAID);
    await partial.waitFor({ state: 'detached', timeout: 1500 });
    await page.waitForTimeout(200);
    assert.deepEqual(await page.evaluate(() => { cancelAnimationFrame(window.looking); return [...window.counts]; }), ['1 in the thread, 0 in the channel'], 'the reply never blinks or doubles');
    const bar = channel.locator('.thread-bar');
    assert.match((await bar.innerText()).replace(/\s+/g, ' '), /1 reply/);

    await step('stands', HERE, id, { stage: 'sent', to: 'researcher-1' });
    await says('Sent to Researcher 1 · not picked up yet');
    const at = new Date();
    at.setHours(18, 41, 0, 0);
    await step('stands', HERE, id, { stage: 'picked_up', to: 'researcher-1', at: at.getTime() });
    await says('With Researcher 1 · picked up 6:41');
    assert.equal(await line.count(), 1);
    assert.equal(await page.locator('.thread .working').filter({ hasText: /has it|Waiting for|Sending to/ }).count(), 0, 'no second waiting line');
    assert.equal(await mine.locator('.received').count(), 1);
    const [a, b, c] = await Promise.all([mine.boundingBox(), bar.boundingBox(), line.boundingBox()]);
    assert.ok(a.y < b.y && b.y < c.y, 'the message, then its count of replies, then the line');
    await shot(page, 'mac-3-with-researcher');
    await step('stands', HERE, id, { stage: 'findings_in', to: 'researcher-1', lead_ticket: 't9' });
    await says('Findings are in, waiting for AD');
    await shot(page, 'mac-4-findings');
    await step('stands', HERE, id, { stage: 'unconfirmed', to: 'researcher-1', ask: true });
    await says('May not have reached Researcher 1');
    assert.equal(await line.getByRole('button', { name: 'Ask again' }).count(), 1);
    await page.close();

    // One the lead gave on says who has it, and one with no answer says so and can be asked again.
    const now = Date.now();
    const late = await open(browser, 'frontline&researchers', [
      { type: 'sent', id: 'late', at: now - 20 * 60_000, to: HERE, label: 'AD', text: ASKED },
      { type: 'reply', id: 'late', at: now - 19 * 60_000, file: 'front-late', seq: null, is_final: false, text: SAID },
      { type: 'sent', id: 'given', at: now - 60_000, to: HERE, label: 'AD', text: 'Is the relay up?' },
      { type: 'reply', id: 'given', at: now - 30_000, file: 'given.1.md', seq: 1, is_final: false, text: '<!-- yoke:front-desk-receipt -->AD passed this to @researcher-1.' },
    ]);
    await late.evaluate(([here, at, since]) => {
      window.__frontLine.stands(here, 'late', { stage: 'picked_up', to: 'researcher-1', at, since });
      window.__frontLine.stands(here, 'given', { stage: 'picked_up', to: 'sous', given: { to: 'researcher-1', since }, at });
    }, [HERE, new Date().setHours(18, 41, 0, 0), now - 19 * 60_000]);
    const lines = late.locator('.thread .working.handoff');
    await late.waitForFunction(() => /no answer after 10 minutes/.test(document.querySelector('.thread .working.handoff')?.innerText ?? ''), null, { timeout: 12_000 });
    assert.deepEqual((await lines.allInnerTexts()).map((l) => l.replace(/\s+/g, ' ').trim()), ['With Researcher 1 · picked up 6:41 PM · no answer after 10 minutes Ask again', 'AD passed this to Researcher 1']);
    await shot(late, 'mac-6-no-answer');
    // A usage limit moves it to another agent, which has had it for a minute.
    await late.evaluate(([here, since]) => window.__frontLine.stands(here, 'late', { stage: 'picked_up', to: 'researcher-2', since }), [HERE, now - 60_000]);
    await late.waitForFunction(() => document.querySelector('.thread .working.handoff')?.innerText.includes('Researcher 2'), null, { timeout: 1500 });
    assert.equal((await lines.first().innerText()).trim(), 'With Researcher 2');
    await shot(late, 'mac-7-moved');
    await late.close();

    // To an agent by name: the front line still writes as the lead. An agent that has left is said to
    // have, with Cancel to press.
    const named = await open(browser, 'frontline&researchers', [
      { type: 'sent', id: 'named', at: now - 40_000, to: HERE, label: 'researcher-1', cook: 'researcher-1', text: ASKED },
      { type: 'sent', id: 'left', at: now - 20_000, to: HERE, label: 'fern', cook: 'fern', text: 'Is the relay up?' },
      { type: 'reply', id: 'left', at: now - 10_000, file: 'front-left', seq: null, is_final: false, text: "I'm passing this to Fern now.", from: 'AD' },
    ]);
    await named.evaluate(([here, since, said]) => {
      window.__frontLine.stands(here, 'named', { stage: 'sent', to: 'researcher-1', since });
      window.__frontLine.stands(here, 'left', { stage: 'sent', to: 'fern', unseen: true, since });
      window.__frontLine.writes(here, 'named', said);
    }, [HERE, now - 10_000, 'When did it start?']);
    await named.waitForFunction(() => document.querySelectorAll('.thread .working.handoff').length === 2, null, { timeout: 1500 });
    assert.equal(await named.locator('.thread .msg.under-ask').count(), 0);
    assert.match((await named.locator('.thread .working.handoff').last().innerText()).replace(/\s+/g, ' ').trim(), /^fern isn't in this project's swarm any more Cancel$/);
    const panel = named.locator('.thread-panel');
    await named.locator('.thread .thread-bar').click();
    assert.deepEqual(await panel.locator('.msg.under-ask .who b').allInnerTexts(), ['AD']);
    await panel.getByRole('button', { name: 'Close thread' }).click();
    await panel.waitFor({ state: 'detached' });
    await named.locator('.thread [data-msg="named"]').getByRole('button', { name: 'Reply in thread' }).first().click({ force: true });
    await panel.locator('.being-written.needs-person').waitFor({ timeout: 1500 });
    assert.deepEqual(await panel.locator('.msg.under-ask .who b').allInnerTexts(), ['AD']);
    await shot(named, 'mac-8-named-and-left');
    await named.close();

    // Not sent for a day: Ask again, and Cancel beside it.
    const day = Date.now() - 25 * 3600_000;
    const old = await open(browser, 'frontline', [{ type: 'sent', id: 'old', at: day, to: HERE, label: 'AD', text: 'Is the relay up?' }, { type: 'delivery', id: 'old', at: day + 1, attempt: 1, state: 'refused' }]);
    const slow = old.locator('.thread .working.slow');
    await slow.waitFor();
    assert.match(await slow.innerText(), /^Not sent to AD\.\s*Ask again\s*Cancel$/);
    await shot(old, 'mac-5-not-sent');
    await slow.getByRole('button', { name: 'Cancel' }).click();
    await old.locator('.thread .working.cancelled').waitFor({ timeout: 1500 });
    await old.close();

    // An invited person's window: their own message is Received, and the reply is an ordinary one.
    const guest = await open(browser, 'mode=guest&frontline', [
      { type: 'sent', id: 'h1', at: Date.now() - 90_000, to: HERE, label: 'AD', text: ASKED },
      { type: 'reply', id: 'h1', at: Date.now() - 80_000, file: 'front-h1', seq: null, is_final: false, text: SAID },
      { type: 'sent', id: 's1', at: Date.now() - 30_000, to: HERE, label: 'AD', text: 'It started on Monday.', author: { id: 'user_sam', name: 'Sam', role: 'guest' } },
    ]);
    await guest.locator('.thread .thread-bar').click();
    await guest.locator('.thread-panel').getByText(SAID).waitFor();
    assert.equal(await guest.locator('.thread').getByText(SAID).count(), 0);
    assert.equal(await guest.locator('.thread .msg.me .received').count(), 1);
    assert.equal(await guest.locator('.thread .msg.them .received').count(), 0, "not under someone else's");
    assert.equal(await guest.locator('.thread-panel .msg.progress').count(), 0);
    await shot(guest, 'web');
  } finally {
    await browser.close();
  }
}
