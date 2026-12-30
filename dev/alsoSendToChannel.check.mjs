// python3 scripts/check-ui.py -- node dev/alsoSendToChannel.check.mjs [OUT_DIR]
// A thread reply also sent to the channel, in Chromium and WebKit: a person's, by the checkbox under
// the thread's message box, and an agent's post. Each shows in the channel at its own time with a
// link that opens its thread; a reply without it stays in the thread.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });
const ID = '01SEEDLOCAL';
const now = Date.now() - 3_600_000;
const ask = (id, min, text) => ({ type: 'sent', id, at: now + min * 60_000, to: ID, label: 'Concierge', text });
const answer = (id, min, text) => ({ type: 'reply', id, at: now + min * 60_000, file: `${id}-${min}.md`, seq: null, is_final: true, text });
const post = (id, min, text, more) => ({ type: 'posted', id, at: now + min * 60_000, file: `${id}.md`, text, answers: 'a', ...more });
const events = [
  ask('a', 0, 'Can we ship the new pricing page this week, with the FAQ and the yearly discount that Sam asked for on Monday?'),
  answer('a', 2, 'Yes. Two things are left.'),
  ask('d', 12, 'What broke the build last night?'),
  answer('d', 14, 'A flaky test.'),
  post('f', 20, 'The FAQ is written.'),
  post('g', 21, 'The new pricing page is live for everyone.', { also_channel: true }),
];

async function run(engine) {
  const name = engine.name();
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const errors = [];
    page.on('pageerror', (e) => { if (!/access control/.test(e.message)) errors.push(e.message); });
    await page.addInitScript(([id, events]) => localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events)), [ID, events]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(async (id) => { const app = await import('/src/app.ts'); app.select(id); await app.setView('chat'); }, ID);
    const channel = page.locator('.thread');
    const panel = page.locator('.thread-panel');
    const box = panel.locator('.composer-wrap .vc-text');
    const shot = (n) => out ? page.screenshot({ path: `${out}/${n}-${name}.png` }) : null;
    const keys = (at) => at.locator('[data-msg]').evaluateAll((all) => all.map((m) => m.dataset.msg));
    await channel.locator('[data-msg="d"]').waitFor();

    // An agent's post: in the channel with a link, and counted in the thread like the other.
    assert.deepEqual(await keys(channel), ['a', 'd', 'g#0'], 'only the post marked for the channel is there');
    const link = channel.locator('.replied-to-thread');
    assert.match(await link.innerText(), /^Replied to a thread:\s+Can we ship the new pricing page/);
    const [l, m] = [await link.boundingBox(), await channel.locator('[data-msg="g#0"]').boundingBox()];
    assert.ok(l.y + l.height <= m.y + 1 && m.y - l.y - l.height < 12, `right over its message (${JSON.stringify({ l, m })})`);
    assert.match(await channel.locator('.thread-bar[data-thread="a"]').innerText(), /3 replies/);
    assert.equal(await page.locator('main .also-channel').isVisible(), false, 'nothing to tick in the channel');
    await shot('channel');
    await link.click();
    await panel.locator('[data-msg="g#0"].shown').waitFor();
    assert.deepEqual(await keys(panel), ['a', 'a#0', 'f#0', 'g#0']);

    // A person's: by the keyboard, and for that reply alone.
    const tick = panel.getByRole('checkbox', { name: 'Also send to channel' });
    await tick.waitFor();
    assert.equal(await tick.isChecked(), false);
    const [t, b, w] = [await tick.boundingBox(), await box.boundingBox(), await panel.boundingBox()];
    assert.ok(t.y > b.y + b.height && t.y + t.height <= w.y + w.height, `under the box, inside the panel (${JSON.stringify({ t, b, w })})`);
    await box.fill('Thanks, telling the customers now.');
    await tick.focus();
    await page.keyboard.press('Space');
    assert.equal(await tick.isChecked(), true);
    await shot('ticked');
    await box.press('Enter');
    await channel.locator('.bubble', { hasText: 'telling the customers' }).waitFor();
    await panel.locator('.bubble', { hasText: 'telling the customers' }).waitFor();
    assert.equal(await tick.isChecked(), false, 'the next reply starts without it');
    await box.fill('And a note just for here.');
    await box.press('Enter');
    await panel.locator('.bubble', { hasText: 'just for here' }).waitFor();
    assert.equal(await channel.locator('.bubble', { hasText: 'just for here' }).count(), 0, 'only in the thread');
    await shot('sent');

    // Its own link opens the thread at it, with the keyboard too.
    await box.press('Escape');
    await panel.waitFor({ state: 'detached' });
    assert.equal(await link.count(), 2);
    await shot('both');
    const key = await channel.locator('.msg.me', { hasText: 'telling the customers' }).getAttribute('data-msg');
    await link.nth(1).focus();
    await page.keyboard.press('Enter');
    await panel.locator(`[data-msg="${key}"].shown`).waitFor();
    assert.deepEqual(errors, []);
    console.log(`${name}: ok`);
  } finally {
    await browser.close();
  }
}
await Promise.all([chromium, webkit].map(run));
