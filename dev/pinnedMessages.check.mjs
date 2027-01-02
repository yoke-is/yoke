// python3 scripts/check-ui.py -- node dev/pinnedMessages.check.mjs [OUT_DIR]
// A thread's pin button, left of its Secret link, and the Pinned list it fills below Threads: the newest
// pin first, from every channel, under its thread's name, opened with a press at its newest message, kept over a reload, in reach when there are many.
// For the host, an invited person and a narrow window, in Chromium and WebKit.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });
const ID = '01SEEDLOCAL';

async function run(engine, who) {
  const name = `${who}-${engine.name()}`, guest = who === 'guest';
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: who === 'narrow' ? 760 : 1280, height: 860 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => { if (!/access control/.test(e.message)) errors.push(e.message); });
    const events = Array.from({ length: 30 }, (_, i) => ['sent', 'reply'].map((type) => ({ type, id: `m${i}`, at: Date.now() - (60 - i) * 60_000 + (type === 'reply' ? 1000 : 0),
      ...(type === 'sent' ? { to: ID, label: 'AD', text: `Is step ${i} of the pricing page ready?`, ...(guest ? { author: { id: 'user_sam', name: 'Sam', role: 'guest' } } : {}) } : { file: `m${i}.md`, seq: null, is_final: true, text: `Step ${i} is ready.${i === 29 ? '\n\n<!-- yoke:thread-name Pricing page launch -->' : ''}` }) }))).flat();
    await page.addInitScript(([id, events]) => { if (!localStorage.getItem(`yoke-mock-thread-${id}`)) localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events)); }, [ID, events]);
    const open = async () => {
      await page.goto(`${process.env.YOKE_MOCK_URL}?demochannels&calm&silent&update=none&relay=up&${guest ? 'mode=guest' : 'members=3'}`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      await page.locator('[data-channel="general"].current').waitFor();
    };
    await open();
    const launch = guest ? '01MSGLAUNCH2' : '01MSGLAUNCH1';
    const reply = { type: 'reply', id: launch, at: Date.now(), file: 'launch.md', seq: null, is_final: true, text: 'The announcement is drafted.' };
    await page.evaluate(async ([id, event]) => { await (await import('/src/app.ts')).call('chat_record', { id, event }); }, [ID, reply]);
    const panel = page.locator('.thread-panel'), pin = panel.getByRole('button', { name: 'Pin message' }), rows = page.locator('.pin-list .pin-row');
    const close = async () => { await panel.locator('.side-panel-close').click(); await panel.waitFor({ state: 'detached' }); };
    const bar = (id) => page.locator(`.thread .thread-bar[data-thread="${id}"]`);
    assert.equal(await page.locator('.pin-list').count(), 0, 'no list with nothing pinned');

    await bar('m29').click();
    assert.equal(await pin.getAttribute('aria-pressed'), 'false');
    await pin.press('Enter');
    await rows.first().waitFor();
    assert.equal(await pin.getAttribute('aria-pressed'), 'true');
    assert.ok(await pin.evaluate((el) => el === document.activeElement), 'the keyboard stays on the button');
    assert.equal(await rows.first().innerText(), 'Pricing page launch', "listed by its thread's name");
    if (!guest) {
      const rename = async (to) => { await panel.getByRole('button', { name: 'Rename thread' }).click(); await panel.getByRole('textbox', { name: 'Thread name' }).fill(to); await page.keyboard.press('Enter'); };
      const inOrder = () => panel.locator('.side-panel-head').evaluate((head) => {
        const at = ['.thread-name', '.thread-pin', '.secret-link-button', '.side-panel-close'].map((s) => head.querySelector(s).getBoundingClientRect());
        return at.every((r, i) => r.width > 0 && (!i || at[i - 1].right <= r.left)) && at[3].right <= head.getBoundingClientRect().right;
      });
      assert.ok(await inOrder(), 'the name, the pin, the Secret link and the X, left to right');
      const long = 'What the new pricing page still needs before the big launch';
      await rename(long);
      await rows.filter({ hasText: long }).waitFor();
      assert.ok(await inOrder(), 'with a long name too');
      if (out) await page.screenshot({ path: `${out}/named-${name}.png` });
      await panel.getByRole('button', { name: 'Undo', exact: true }).click();
      await rows.filter({ hasText: 'Pricing page launch' }).waitFor();
    }
    await close();
    await page.locator('.channel-row[data-channel]', { hasText: 'launch' }).click();
    await bar(launch).click();
    await pin.click();
    await page.waitForFunction(() => document.querySelectorAll('.pin-row').length === 2);
    const listed = await rows.allInnerTexts();
    assert.match(listed[1], /Pricing page launch/, 'the newest pin first');
    assert.ok(await page.evaluate(() => document.querySelector('.threads-row').compareDocumentPosition(document.querySelector('.pin-list')) & Node.DOCUMENT_POSITION_FOLLOWING), 'below Threads');
    if (out) await page.screenshot({ path: `${out}/pinned-${name}.png` });
    await close();

    await open();
    await rows.nth(1).waitFor();
    assert.deepEqual(await rows.allInnerTexts(), listed, 'kept over a reload');
    await rows.first().press('Enter');
    await panel.locator(`[data-msg="${launch}"]`).waitFor();
    assert.match(await panel.locator('.side-panel-kicker').innerText(), /launch/i, 'opened in its own channel');
    await pin.click();
    await page.waitForFunction(() => document.querySelectorAll('.pin-row').length === 1);
    await close();

    // A thread longer than the panel opens at its newest message, from a channel it isn't in.
    const long = [0, 1, 2, 3, 4, 5, 6, 7].flatMap((i) => [
      { type: 'sent', id: `t${i}`, at: Date.now() - (20 - i) * 1000, to: ID, label: 'AD', text: i ? `And after step ${i}, what is left?` : 'What does the pricing page still need?', ...(guest ? { author: { id: 'user_sam', name: 'Sam', role: 'guest' } } : {}) },
      { type: 'reply', id: `t${i}`, at: Date.now() - (20 - i) * 1000 + 500, file: `t${i}.md`, seq: null, is_final: true, text: `Step ${i + 1} of 8 is ready. The page has its new prices, and the draft is in the shared folder.` },
    ]);
    await page.evaluate(async ([id, more]) => {
      const { encodeReply } = await import('/src/replyLogic.ts');
      for (const e of more) if (e.type === 'sent' && e.id !== 't0') e.context = encodeReply({ id: 't0', source: 'reply|t0|t0.md', from: 'AD', text: 'Step 1 of 8 is ready.' });
      const key = `yoke-mock-thread-${id}`;
      localStorage.setItem(key, JSON.stringify([...JSON.parse(localStorage.getItem(key)), ...more]));
      localStorage.setItem(`yoke.threads-pinned.${id}`, '["t0"]');
    }, [ID, long]);
    await open();
    await page.locator('.channel-row[data-channel]', { hasText: 'launch' }).click();
    await rows.first().click();
    await panel.locator('[data-msg="t7#0"]').waitFor();
    await page.waitForTimeout(500);
    const end = await panel.locator('.thread-list').evaluate((el) => ({ room: el.scrollHeight - el.clientHeight, left: el.scrollHeight - el.clientHeight - el.scrollTop }));
    if (out) await page.screenshot({ path: `${out}/opened-${name}-${process.env.SHOT_TAG ?? 'after'}.png` });
    assert.ok(end.room > 200, `longer than the panel: ${JSON.stringify(end)}`);
    assert.ok(end.left <= 2, `opens at its newest message: ${JSON.stringify(end)}`);
    await close();

    // Many: they scroll by themselves, and a redraw leaves them there.
    await page.evaluate((id) => localStorage.setItem(`yoke.threads-pinned.${id}`, JSON.stringify(Array.from({ length: 30 }, (_, i) => `m${i}`))), ID);
    await open();
    await rows.nth(29).waitFor();
    const at = await page.evaluate(async () => {
      const box = () => document.querySelector('.pin-list ul');
      const [way, size] = guest(box()) ? ['scrollLeft', 'clientWidth'] : ['scrollTop', 'clientHeight'];
      function guest(el) { return getComputedStyle(el).display === 'flex'; }
      box()[way] = 200;
      const was = box();
      (await import('/src/app.ts')).render();
      return { fresh: was !== box(), kept: box()[way], room: box()[size], wide: document.documentElement.scrollWidth <= innerWidth };
    });
    assert.ok(at.fresh && at.kept === 200 && at.wide, JSON.stringify(at));
    if (out) await page.screenshot({ path: `${out}/many-${name}.png` });
    assert.deepEqual(errors, []);
    console.log(`${name}: ok`);
  } finally {
    await browser.close();
  }
}

const runs = [chromium, webkit].flatMap((e) => ['host', 'guest', 'narrow'].map((who) => [e, who]));
const failed = (await Promise.allSettled(runs.map(([e, who]) => run(e, who)))).flatMap((r, i) => (r.status === 'rejected' ? [`${runs[i][0].name()} ${runs[i][1]}: ${r.reason.message}`] : []));
assert.deepEqual(failed, [], failed.join('\n\n'));
console.log('pinned messages: OK');
