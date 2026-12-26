// Headless check: someone taken off the Yoke team while a conversation they had as one of it is open.
// At the next read its panel closes and a note says why, and the Inbox lists only their own
// conversation with the team.
//   python3 scripts/check-ui.py -- node dev/supportDmLeftTeam.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&update=none&supportdm`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached', timeout: 90_000 });
    // yoke.is lists Bob's and Cy's messages beside the mock's own while this person is on the team.
    await page.evaluate(() => {
      const site = window.__TAURI_INTERNALS__;
      const mock = site.invoke.bind(site);
      window.onTeam = true;
      const wrote = (id, who, body) => ({ id, as: 'member', with: { name: who }, blocked: false, messages: [{ id, from: 'them', body, created_at: new Date().toISOString() }] });
      site.invoke = async (cmd, args) => {
        const page = await mock(cmd, args);
        if (cmd !== 'support_dm_list' || !window.onTeam) return page;
        const conversations = [wrote(11, 'Bob Reyes', 'My board is empty.'), wrote(12, 'Cy Park', 'Is there a Linux build?')].filter((c) => c.id > args.after);
        return { ...page, member: 'cs_00000000000000aa', conversations: [...page.conversations, ...conversations], last: 12 };
      };
    });
    const read = () => page.evaluate(async () => {
      await (await import('/src/supportDm.ts')).refreshSupport();
      (await import('/src/app.ts')).render();
    });
    const inbox = () => page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
    const who = page.locator('section[aria-label="Yoke team messages"] .inbox-who');
    const panel = page.locator('.support-dm-panel');
    await read();
    await inbox();
    await who.first().waitFor();
    assert.deepEqual((await who.allInnerTexts()).sort(), ['Bob Reyes', 'Cy Park', 'DROdio']);
    await page.screenshot({ path: `${out}/left-team-1-inbox-before-${name}${tag}.png` });
    await page.locator('button.support-inbox-item', { hasText: 'Bob Reyes' }).click();
    await panel.locator('.dm-text', { hasText: 'My board is empty.' }).waitFor();

    await page.evaluate(() => { window.onTeam = false; });
    await read();
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    await page.screenshot({ path: `${out}/left-team-2-panel-closed-${name}${tag}.png` });
    const open = await panel.count();
    const said = await page.getByText("You're no longer on the Yoke team, so your conversation with Bob Reyes closed.").count();
    await inbox();
    await who.first().waitFor();
    await page.screenshot({ path: `${out}/left-team-3-inbox-after-${name}${tag}.png` });
    assert.equal(open, 0, `${name}: the conversation is still open`);
    assert.ok(said > 0, `${name}: nothing says why it closed`);
    assert.deepEqual(await who.allInnerTexts(), ['DROdio'], `${name}: the Inbox still lists the team's conversations`);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
console.log('ok', { out });
