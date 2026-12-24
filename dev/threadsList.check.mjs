// python3 scripts/check-ui.py -- node dev/threadsList.check.mjs [OUT_DIR]
// The Threads row above the channels, in Chromium and WebKit: it lists the threads the person is in
// across channels, the newest reply first and unread ones marked; each opens beside the list, and a
// reply written there goes in its own channel. For the host, an invited person and a narrow window.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });
const ID = '01SEEDLOCAL';
const sent = (id, minutes, text, more = {}) => ({ type: 'sent', id, at: Date.now() - minutes * 60_000, to: ID, label: 'AD', text, ...more });
const answer = (id, at, text) => ({ type: 'reply', id, at, file: `${id}-${at}.md`, seq: null, is_final: true, text });

async function run(engine, who) {
  const name = `${who}-${engine.name()}`;
  const guest = who === 'guest';
  const author = guest ? { id: 'user_sam', name: 'Sam', role: 'guest' } : undefined;
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: who === 'narrow' ? 760 : 1280, height: 860 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => { if (!/access control/.test(e.message)) errors.push(e.message); });
    const filler = Array.from({ length: 30 }, (_, i) => [sent(`f${i}`, 400 - i, `Question ${i}`, { author }), answer(`f${i}`, Date.now() - (300 - i) * 60_000, `Answer ${i}`)]).flat();
    const events = [...filler, sent('g', 40, 'Can we ship the new pricing page this week?', { author }), answer('g', Date.now() - 35 * 60_000, 'Yes, two things are left.'),
      sent('o', 34, 'Only between others.', { author: { id: 'm9', name: 'Kim', role: 'guest' } }), answer('o', Date.now() - 33 * 60_000, 'Noted.')];
    await page.addInitScript(([id, events]) => { if (!localStorage.getItem(`yoke-mock-thread-${id}`)) localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events)); }, [ID, events]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?demochannels&calm&silent&update=none&relay=up&${guest ? 'mode=guest' : 'members=3'}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('[data-channel="general"].current').waitFor();
    const record = (event) => page.evaluate(async ([id, event]) => { await (await import('/src/app.ts')).call('chat_record', { id, event }); }, [ID, event]);
    const launch = guest ? '01MSGLAUNCH2' : '01MSGLAUNCH1';
    await record(answer(launch, Date.now() - 10 * 60_000, 'The announcement is drafted.'));

    const row = page.locator('.threads-row');
    const items = page.locator('.threads-list .threads-item');
    const seen = () => items.evaluateAll((all) => all.slice(0, 2).map((x) => [x.dataset.thread, x.querySelector('.threads-channel').textContent, x.classList.contains('unread')]));
    const until = async (want, why) => {
      const end = Date.now() + 15_000;
      let now;
      do { now = await seen(); if (JSON.stringify(now) === JSON.stringify(want)) return; await page.waitForTimeout(100); } while (Date.now() < end);
      assert.deepEqual(now, want, why);
    };
    await row.click({ timeout: 10_000 });
    await until([[launch, '#launch', false], ['g', '#General', false]], 'both channels, the newest reply first');
    assert.equal(await page.locator('.threads-item[data-thread="o"]').count(), 0, "others' own thread isn't listed");
    assert.equal(await page.locator('.threads-unread').count(), 0);
    assert.equal(await page.locator('main .composer-wrap').count(), 0, 'no message box for a channel out of sight');

    await record(answer('g', Date.now(), 'Both are done. Ship it.'));
    await until([['g', '#General', true], [launch, '#launch', false]], 'the one with a new reply first, and unread');
    assert.match(await items.first().innerText(), /Ship it\.[\s\S]*2 replies[\s\S]*New/);
    assert.equal(await page.locator('.threads-unread').innerText(), '1');
    if (out) await page.screenshot({ path: `${out}/list-${name}.png` });

    // A redraw leaves the list where it was scrolled to.
    const scrolled = await page.locator('.threads-list').evaluate((el) => { el.scrollTop = 300; return el.scrollTop; });
    assert.equal(scrolled, 300);
    await page.waitForTimeout(4500);
    assert.equal(await page.locator('.threads-list').evaluate((el) => el.scrollTop), 300, 'a redraw keeps the scroll');
    await page.locator('.threads-list').evaluate((el) => { el.scrollTop = 0; });

    const panel = page.locator('.thread-panel');
    await items.first().click();
    await panel.locator('[data-msg="g"]').waitFor();
    assert.equal(await page.locator('.threads-list').count(), 1, 'the list stays behind the thread');
    await until([['g', '#General', false], [launch, '#launch', false]], 'opening one marks it read');
    if (out) await page.screenshot({ path: `${out}/open-${name}.png` });
    await panel.locator('.side-panel-close').click();
    await panel.waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.thread), 'g', 'closing goes back to its row');

    await items.nth(1).press('Enter');
    await panel.locator(`[data-msg="${launch}"]`).waitFor();
    assert.match(await panel.locator('.side-panel-kicker').innerText(), /launch/i);
    const box = panel.locator('.composer-wrap .vc-text');
    await box.fill('Send it to me first');
    await box.press('Enter');
    await panel.getByText('Send it to me first').first().waitFor();
    if (!guest) {
      const terminal = panel.locator('.composer-wrap button[aria-label*="erminal"]');
      await terminal.click();
      await page.locator('main .term-drawer').waitFor();
      await terminal.click();
      await page.locator('.term-drawer').waitFor({ state: 'detached' });
    }
    await panel.locator('.side-panel-close').click();
    await panel.waitFor({ state: 'detached' });
    await until([[launch, '#launch', false], ['g', '#General', false]], 'your own reply moves it up, and is not new to you');
    assert.match(await items.first().innerText(), /You: Send it to me first/);

    await page.locator('[data-channel="general"]').click();
    await page.locator('.thread [data-msg="g"]').waitFor();
    assert.equal(await page.locator('.threads-list').count(), 0, 'a channel takes the place of the list');
    assert.equal(await page.locator('main .composer-wrap').count(), 1);
    assert.equal(await page.locator('.thread-box').getByText('Send it to me first').count(), 0, 'the reply went in launch, not General');
    assert.deepEqual(errors, []);
    console.log(`${name}: ok`);
  } finally {
    await browser.close();
  }
}

const runs = [[chromium, 'host'], [webkit, 'host'], [chromium, 'guest'], [chromium, 'narrow'], [webkit, 'narrow']];
const failed = (await Promise.allSettled(runs.map(([e, who]) => run(e, who)))).flatMap((r, i) => (r.status === 'rejected' ? [`${runs[i][0].name()} ${runs[i][1]}: ${r.reason.message}`] : []));
assert.deepEqual(failed, [], failed.join('\n\n'));
console.log('threads list: OK');
