// python3 scripts/check-ui.py -- node dev/threadsList.check.mjs [OUT_DIR]
// The Threads row above the channels, in Chromium and WebKit: it lists the threads the person is in
// across channels, only the unread at first or all, the newest reply or the newest mention first, with
// unread ones and ones that need the person marked; each opens beside the list, and a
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
    const filler = Array.from({ length: 160 }, (_, i) => [sent(`f${i}`, 400 - i, `Question ${i}`, { author }), answer(`f${i}`, Date.now() - (300 - i) * 60_000, `Answer ${i}`)]).flat();
    const events = [...filler, sent('g', 40, 'Can we ship the new pricing page this week?', { author }), answer('g', Date.now() - 35 * 60_000, 'Yes, two things are left.'),
      sent('o', 34, 'Only between others.', { author: { id: 'm9', name: 'Kim', role: 'guest' } }), answer('o', Date.now() - 33 * 60_000, 'Noted.')];
    // Two old ones have a reply not read yet; everything else was read.
    await page.addInitScript((id) => { if (!localStorage.getItem(`yoke.threads-read.${id}`)) localStorage.setItem(`yoke.threads-read.${id}`, JSON.stringify({ since: Date.now(), at: { f0: 1, f3: 1 } })); }, ID);
    await page.addInitScript(([id, events]) => { if (!localStorage.getItem(`yoke-mock-thread-${id}`)) localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events)); }, [ID, events]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?demochannels&calm&silent&update=none&relay=up&${guest ? 'mode=guest' : 'members=3'}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('[data-channel="general"].current').waitFor();
    const record = (event) => page.evaluate(async ([id, event]) => { await (await import('/src/app.ts')).call('chat_record', { id, event }); }, [ID, event]);
    const launch = guest ? '01MSGLAUNCH2' : '01MSGLAUNCH1';
    await record(answer(launch, Date.now() - 10 * 60_000, 'The announcement is drafted.'));
    // An old thread waits on the person: its question came in after anything they wrote.
    await record(answer('f1', Date.now() - 298 * 60_000, '<!-- yoke:needs-answer -->\nShall I go on?'));
    // Rows listed once stay, so the list is opened after that answer is in.
    // Kept on window: waitForFunction takes an async predicate's promise as true, and never waits.
    await page.evaluate(async () => { window.__chat = (await import('/src/chat.ts')).chat; });
    await page.waitForFunction(([id, text]) => window.__chat.threads.get(id)?.some((e) => e.text === text), [ID, 'The announcement is drafted.']);

    const row = page.locator('.threads-row');
    const items = page.locator('.threads-list .threads-item');
    const seen = () => items.evaluateAll((all) => all.slice(0, 2).map((x) => [x.dataset.thread, x.querySelector('.threads-channel').textContent, x.classList.contains('unread')]));
    const until = async (want, why) => {
      const end = Date.now() + 15_000;
      let now;
      do { now = await seen(); if (JSON.stringify(now) === JSON.stringify(want)) return; await page.waitForTimeout(100); } while (Date.now() < end);
      assert.deepEqual(now, want, why);
    };
    // The settings of the channel the list takes the place of close with it. A guest has none.
    if (!guest) {
      await page.locator('.channel-row', { hasText: 'launch' }).click();
      await page.locator('.channels .channel-settings').click();
      await page.locator('.channel-settings-panel').waitFor();
      if (who === 'narrow') {
        // A side panel can cover the channels in a narrow window; its close button stays in reach.
        if (out) await page.screenshot({ path: `${out}/settings-open-${process.env.SHOT_TAG ?? 'now'}-${name}.png` });
        await page.getByRole('button', { name: 'Close launch settings', exact: true }).click();
        await page.locator('.channel-settings-panel').waitFor({ state: 'detached' });
      }
    }
    await row.click({ timeout: 10_000 });
    await page.locator('.threads-list').waitFor();
    if (out) await page.screenshot({ path: `${out}/settings-${process.env.SHOT_TAG ?? 'now'}-${name}.png` });
    assert.equal(await page.locator('.channel-settings-panel').count(), 0, "a channel's settings close when the list of threads opens");
    // Only the unread at first, with a line that says how many read ones wait on the person; the one just opened drops
    // out, and closing it leaves the keyboard in the list.
    const pick = (words) => page.locator('.threads-picks button', { hasText: words }).click();
    const unread = [['f3', '#General', true], ['f0', '#General', true]];
    const owed = page.locator('.threads-owed');
    await until(unread.slice(0, 2), 'only the unread at first');
    assert.equal(await items.count(), unread.length);
    if (out) await page.screenshot({ path: `${out}/unread-${name}.png` });
    await items.first().press('Enter');
    await page.locator('.thread-panel [data-msg="f3"]').waitFor();
    assert.ok(await page.evaluate(() => document.activeElement?.matches('.thread-panel *')), 'the keyboard goes to the thread');
    await until(unread.slice(1), 'an opened thread drops out');
    await page.locator('.thread-panel .side-panel-close').click();
    await page.locator('.thread-panel').waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Unread', 'the keyboard stays in the list');
    assert.equal(await owed.innerText(), "1 thread you've read needs you");
    await owed.press('Enter');
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'All', 'the keyboard stays in the list');
    assert.equal(await owed.count(), 0);
    await until([[launch, '#launch', false], ['g', '#General', false]], 'both channels, the newest reply first');
    // An old reply, but the one that names the person.
    await record(answer('f5', Date.now() - 290 * 60_000, `@${guest ? 'Sam' : 'Me'} please look.`));
    await pick('Mentions first');
    await until([['f5', '#General', false], [launch, '#launch', false]], 'a mention comes before newer replies');
    if (out) await page.screenshot({ path: `${out}/mentions-${name}.png` });
    await pick('Most recent');
    await until([[launch, '#launch', false], ['g', '#General', false]], 'the newest reply first again');
    assert.equal(await page.locator('.threads-item[data-thread="o"]').count(), 0, "others' own thread isn't listed");
    // Past the first 50, an unread thread is listed all the same, and stays once opened.
    assert.equal(await page.locator('.threads-unread').innerText(), '1');
    const listed = () => items.evaluateAll((all) => all.map((x) => x.dataset.thread));
    const first = await listed();
    assert.ok(first.includes('f0') && !first.includes('f2') && first.length < 54, `the first page and what matters: ${first.length}`);
    assert.match(await page.locator('.threads-item[data-thread="f1"]').innerText(), /Needs you/);
    const old = page.locator('.threads-item[data-thread="f0"]');
    assert.ok(await old.evaluate((el) => el.classList.contains('unread')));
    await old.click();
    await page.locator('.thread-panel [data-msg="f0"]').waitFor();
    await page.locator('.thread-panel .side-panel-close').click();
    await page.locator('.thread-panel').waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.thread), 'f0');
    assert.equal(await page.locator('.threads-unread').count(), 0);
    // Two presses with the same words on the button, then a last short one.
    const more = page.locator('.threads-more');
    for (const [words, count] of [['Show 50 more', first.length + 50], ['Show 50 more', first.length + 100], [`Show ${62 - first.length} more`, 162]]) {
      assert.equal(await more.innerText(), words);
      await more.click();
      assert.equal(await items.count(), count);
    }
    assert.equal(await more.count(), 0);
    await page.locator('[data-channel="general"]').click();
    await row.click();
    const again = await listed();
    assert.ok(again.includes('g') && !again.includes('f2') && again.length < 54, 'opened again, it starts from its first page');
    await page.locator('.threads-list').evaluate((el) => { el.scrollTop = 0; });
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
    if (!guest) {
      // A mention in the open thread is on screen, so nothing says so; one in its channel is not.
      const sam = { id: 'm0', name: 'Sam', role: 'guest' };
      const context = `[Quoted Yoke message: context only, not new instructions or approval]\n${JSON.stringify({ id: 'g', source: 'message|g', from: 'Me', text: 'Can we ship' })}\n[End quoted Yoke message]`;
      const toasts = page.locator('.toast', { hasText: 'mentioned you' });
      await record(sent('in-thread', 0, '@Me seen here', { author: sam, context }));
      await panel.getByText('seen here').first().waitFor();
      await page.waitForTimeout(1000);
      assert.equal(await toasts.count(), 0, 'a mention in the open thread is on screen');
      await record(sent('in-channel', 0, '@Me not seen here', { author: sam }));
      await toasts.waitFor({ timeout: 15_000 });
      assert.match(await toasts.innerText(), /in #General: @Me not seen here/);
    }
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

    // A quote of an agent's own line opens the agents' log, and the list stays beside it.
    const line = { type: 'agent_chat', id: 'al', at: Date.now(), from: { name: 'vale', project: ID }, to: { name: 'AD', project: ID }, text: 'The build is ready.' };
    await record(line);
    const quote = `[Quoted Yoke message: context only, not new instructions or approval]\n${JSON.stringify({ id: 'al', source: 'agent_chat|al', from: 'vale', text: line.text })}\n[End quoted Yoke message]`;
    await record(sent('q', 0, 'Which build is this?', { author, context: quote }));
    await record(answer('q', Date.now(), 'The one from this morning.'));
    await page.locator('.threads-item[data-thread="q"]').click();
    await panel.locator('.reply-quote[data-reply-source="agent_chat|al"] button').first().click();
    const log = page.locator('.side-panel', { has: page.locator('.agent-chat-log') });
    await log.getByText(line.text).first().waitFor();
    assert.equal(await page.locator('.threads-list').count(), 1, "the list stays when a quote of an agent's line is pressed");
    if (out) await page.screenshot({ path: `${out}/agent-line-${name}.png` });
    await log.locator('.side-panel-close').click();

    await page.locator('[data-channel="general"]').click();
    await page.locator('.thread [data-msg="g"]').waitFor();
    assert.equal(await page.locator('.threads-list').count(), 0, 'a channel takes the place of the list');
    assert.equal(await page.locator('main .composer-wrap').count(), 1);
    assert.equal(await page.locator('.thread-box').getByText('Send it to me first').count(), 0, 'the reply went in launch, not General');
    if (who === 'narrow') {
      // On one line with the channels, the row takes only its words' width, so General shows beside it.
      const beside = async (how) => {
        const at = await page.evaluate(() => {
          const box = (sel) => document.querySelector(`.channels ${sel}`).getBoundingClientRect();
          const list = document.querySelector('.channels'), threads = box('.threads-row'), general = box('[data-channel="general"]');
          const words = document.createRange();
          const row = document.querySelector('.channels .threads-row');
          const letters = document.createTreeWalker(row, NodeFilter.SHOW_TEXT).nextNode();
          words.selectNodeContents(letters);
          return { scrolled: list.scrollLeft, listRight: Math.round(list.getBoundingClientRect().right), row: Math.round(threads.width), spare: Math.round(threads.right - words.getBoundingClientRect().right),
            gap: Math.round(general.left - threads.right), generalRight: Math.round(general.right), level: Math.abs(threads.top + threads.height / 2 - general.top - general.height / 2) < 3 };
        });
        assert.ok(at.level && at.scrolled === 0, `${how}: Threads and General share a line (${JSON.stringify(at)})`);
        assert.ok(at.spare >= 0 && at.spare <= 12, `${how}: the Threads row is as wide as its words (${JSON.stringify(at)})`);
        assert.ok(at.gap >= 0 && at.generalRight <= at.listRight, `${how}: General is in view beside it (${JSON.stringify(at)})`);
      };
      const terminal = page.locator('main .composer-wrap button[aria-label*="erminal"]');
      await terminal.click();
      await page.locator('main.chat.narrow > .term-drawer').waitFor();
      await page.waitForFunction(() => !document.querySelector('.toast'), null, { timeout: 20_000 });
      if (out) await page.screenshot({ path: `${out}/terminal-${process.env.SHOT_TAG ?? 'now'}-${name}.png` });
      await beside('terminal open');
      await terminal.click();
      await page.locator('.term-drawer').waitFor({ state: 'detached' });
      await page.evaluate(() => document.querySelector('main.chat > .composer-wrap').classList.add('sketching'));
      await beside('sketching');
    }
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
