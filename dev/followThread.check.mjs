// python3 scripts/check-ui.py -- node dev/followThread.check.mjs [OUT_DIR]
// Following a thread between other people, in Chromium and WebKit: it joins the person's Threads, a new
// reply there is unread until it is opened, and it lasts a reload. A thread out of their sight isn't
// listed, someone else in the same browser doesn't follow it, and unfollowing leaves their own threads.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });
const ID = '01SEEDLOCAL';
const KEY = `yoke-mock-thread-${ID}`;
const ago = (minutes) => Date.now() - minutes * 60_000;
const kim = { id: 'm9', name: 'Kim', role: 'guest' };
const sent = (id, minutes, text, author) => ({ type: 'sent', id, at: ago(minutes), to: ID, label: 'AD', text, author });
const answer = (id, at, text) => ({ type: 'reply', id, at, file: `${id}-${at}.md`, seq: null, is_final: true, text });
const mine = [sent('own', 50, 'Can we ship the pricing page this week?'), answer('own', ago(48), 'Yes, two things are left.')];
const others = [sent('kim', 40, 'Which photo goes on the launch page?', kim), answer('kim', ago(38), 'The one from the workshop.')];

async function run(engine, narrow) {
  const name = `${narrow ? 'narrow' : 'wide'}-${engine.name()}`;
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: narrow ? 480 : 1280, height: 860 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => { if (!/access control/.test(e.message)) errors.push(e.message); });
    const shot = (what) => (out ? page.screenshot({ path: `${out}/${what}-${name}.png` }) : null);
    const open = async (mode = 'members=3') => {
      await page.goto(`${process.env.YOKE_MOCK_URL}?calm&silent&update=none&relay=up&${mode}`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      await page.locator('.threads-row').waitFor();
    };
    const keep = (events) => page.evaluate(([key, events]) => localStorage.setItem(key, JSON.stringify(events)), [KEY, events]);
    const record = (event) => page.evaluate(async ([id, event]) => { await (await import('/src/app.ts')).call('chat_record', { id, event }); }, [ID, event]);
    const item = (id) => page.locator(`.threads-item[data-thread="${id}"]`);
    const list = async () => {
      await page.locator('.threads-row').click();
      await page.locator('.threads-picks button', { hasText: 'All' }).click();
      // Their own is there in every step, so the list has been drawn.
      await item('own').waitFor();
    };
    const panel = page.locator('.thread-panel');
    const follow = panel.locator('.thread-follow');
    const close = async () => { await panel.locator('.side-panel-close').click(); await panel.waitFor({ state: 'detached' }); };
    await page.addInitScript(([key, events]) => { if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(events)); }, [KEY, [...mine, ...others]]);

    await open();
    await list();
    assert.equal(await item('kim').count(), 0, "others' thread isn't listed");
    await item('own').click();
    await panel.locator('[data-msg="own"]').waitFor();
    assert.equal(await follow.isVisible(), false, 'their own thread needs no Follow');
    await close();
    await page.locator('[data-channel="general"], .channel-row').first().click();
    await page.locator('.thread .msg-group, .thread [data-msg="kim"]').first().waitFor();
    await page.locator('.thread [data-focus-key$="|kim"]').click();
    await panel.locator('[data-msg="kim"]').waitFor();
    assert.equal(await follow.innerText(), 'Follow');
    await shot('follow');
    await follow.press('Enter');
    await page.waitForFunction(() => document.querySelector('.thread-follow')?.textContent === 'Following');
    assert.ok(await follow.evaluate((b) => b === document.activeElement), 'the keyboard stays on the button');
    await shot('following');
    const fits = await panel.evaluate((el) => { const a = el.querySelector('.thread-follow').getBoundingClientRect(), b = el.querySelector('.side-panel-close').getBoundingClientRect(), e = el.getBoundingClientRect(); return a.right <= b.left && b.right <= e.right && a.left >= e.left; });
    assert.ok(fits, 'the button fits beside the close button');
    await close();

    await list();
    await item('kim').waitFor();
    assert.equal(await page.locator('.threads-unread').count(), 0);
    await record(answer('kim', Date.now(), 'I cropped it for phones too.'));
    await page.locator('.threads-item.unread[data-thread="kim"]').waitFor();
    assert.equal(await page.locator('.threads-unread').innerText(), '1');
    await shot('unread');
    await item('kim').click();
    await panel.getByText('I cropped it for phones too.').first().waitFor();
    await page.locator('.threads-unread').waitFor({ state: 'detached' });
    assert.equal(await follow.innerText(), 'Following', 'opening it only marks it read');
    await close();

    await open();
    await list();
    await item('kim').waitFor();
    assert.equal(await page.locator('.threads-unread').count(), 0, 'read and followed still after a reload');

    // Gone from what they may read, then back.
    const all = await page.evaluate((key) => JSON.parse(localStorage.getItem(key)), KEY);
    await keep(all.filter((e) => e.id !== 'kim'));
    await open();
    await list();
    assert.equal(await item('kim').count(), 0, 'a thread they can no longer see');
    assert.doesNotMatch(await page.locator('.threads-list').innerText(), /launch page/);
    await keep(all);
    await open();
    await list();
    await item('kim').waitFor();

    // Someone else in the same browser, with a thread of their own.
    await keep([...all.filter((e) => e.id !== 'own'), sent('own', 30, 'Mine', { id: 'user_sam', name: 'Sam', role: 'guest' }), answer('own', ago(29), 'Yes.')]);
    await open('mode=guest');
    await list();
    assert.equal(await item('kim').count(), 0, "another person's follow isn't theirs");
    await keep(all);

    await open();
    await list();
    await item('kim').click();
    await follow.click();
    await item('kim').waitFor({ state: 'detached' });
    assert.equal(await follow.innerText(), 'Follow');
    assert.equal(await item('own').count(), 1, 'their own thread stays');

    // Followed again and then written in, it is theirs either way: unfollowing keeps it listed.
    await follow.click();
    await item('kim').waitFor();
    const box = panel.locator('.composer-wrap .vc-text');
    await box.fill('Looks good to me');
    await box.press('Enter');
    await panel.locator('[data-msg].me').first().waitFor();
    await follow.press('Enter');
    await follow.waitFor({ state: 'hidden' });
    assert.ok(await page.evaluate(() => document.activeElement?.matches('.thread-panel .thread-list')), 'the keyboard stays in the thread');
    assert.equal(await item('kim').count(), 1, 'a thread they wrote in stays');
    assert.deepEqual(errors, []);
    console.log(`ok   ${name}`);
  } finally {
    await browser.close();
  }
}

const runs = [[chromium, false], [webkit, false], [chromium, true]];
const failed = (await Promise.allSettled(runs.map((r) => run(...r)))).filter((r) => r.status === 'rejected');
for (const f of failed) console.error(f.reason);
process.exit(failed.length ? 1 : 0);
