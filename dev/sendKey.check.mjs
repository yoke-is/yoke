// Headless check: the key that sends, in every box a message is written in. By default Return sends and
// Shift+Return adds a line; with "⌘Return sends" picked in Settings, Return adds a line and ⌘Return
// sends. The line under each box names the keys in use, except that in a short window it makes room for
// an open sketch or terminal. An invited person picks it in the account menu.
//   python3 scripts/check-ui.py --timeout 400 -- node dev/sendKey.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';
import { openAgentLog } from './openAgentLog.mjs';
import { record, seedThread } from './threadFixture.mjs';

const out = process.argv[2];
assert(out, 'Pass a directory for the screenshots.');
const RETURN = 'Return to send, Shift+Return for a new line';
const CMD = '⌘Return to send, Return for a new line';

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch({ headless: true });
  try {
    let page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const errors = [];
    // WebKit reports a read cut off by the next page load as an access control error.
    const noteError = (e) => { if (!/beads\.local\.json.*access control/.test(e.message)) errors.push(e.message); };
    page.on('pageerror', noteError);
    const open = async (query) => {
      await page.goto(`${process.env.YOKE_MOCK_URL}?${query}`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    };
    const words = (box) => box.evaluate((el) => el.value ?? el.textContent);

    /** Type two lines in `box`, look at the hint, then send. `sent` waits until the words are out. */
    const write = async (cmd, name, box, hint, text, does = 'send') => {
      await box.click();
      await page.keyboard.type(`${text} one`);
      await page.keyboard.press(cmd ? 'Enter' : 'Shift+Enter');
      await page.keyboard.type('two');
      assert.equal(await words(box), `${text} one\ntwo`, `${name}: the other key adds a line`);
      assert.equal((await hint.innerText()).trim(), (cmd ? CMD : RETURN).replace('to send', `to ${does}`), `${name}: the hint`);
      await page.screenshot({ path: `${out}/${engine.name()}-${cmd ? 'cmd' : 'return'}-${name}.png` });
      await page.keyboard.press(cmd ? 'Meta+Enter' : 'Enter');
      await page.waitForFunction((el) => !(el.isConnected && (el.value ?? el.textContent)), await box.elementHandle(), { timeout: 5000 })
        .catch(() => assert.fail(`${name}: the send key didn't send`));
    };

    for (const cmd of [false, true]) {
      await open('hooli=1&signedin=1&silent=1&update=none&supportdm');
      if (cmd) {
        await page.evaluate(async () => { (await import('/src/app.ts')).setMode({ kind: 'settings' }); });
        const section = page.locator('#settings-sending-messages');
        await section.waitFor();
        assert.equal(await section.getByLabel('Return sends', { exact: true }).isChecked(), true);
        await section.getByLabel('⌘Return sends, Return adds a line', { exact: true }).check();
        await section.scrollIntoViewIfNeeded();
        await page.screenshot({ path: `${out}/${engine.name()}-settings.png` });
        await page.evaluate(async () => { (await import('/src/app.ts')).setMode({ kind: 'view' }); });
      }
      const main = page.locator('.composer-wrap .vc');
      await write(cmd, 'channel', main.locator('.vc-text'), main.locator('.send-key-hint'), 'Channel words');
      await page.locator('.msg.me', { hasText: 'Channel words one' }).first().waitFor();

      await page.evaluate(async () => { (await import('/src/supportDm.ts')).openSupportConversation(1); (await import('/src/app.ts')).render(); });
      const support = page.locator('.support-dm-panel');
      await write(cmd, 'yoke-team', support.locator('textarea'), support.locator('.send-key-hint'), 'Team words');
      await support.locator('.dm-text', { hasText: 'Team words one' }).waitFor();
      await support.locator('.side-panel-close').click();

      await page.evaluate(async () => { (await import('/src/supportDm.ts')).writeToSelf(); (await import('/src/app.ts')).render(); });
      const self = page.locator('.self-dm-panel');
      await write(cmd, 'yourself', self.locator('textarea'), self.locator('.send-key-hint'), 'Note words', 'save');
      await self.locator('.dm-text', { hasText: 'Note words one' }).waitFor();
      await self.locator('.side-panel-close').click();

      await page.evaluate(async () => {
        const { selectedProject } = await import('/src/app.ts');
        (await import('/src/supportTicket.ts')).startTicket(selectedProject(), '');
      });
      const ticket = page.locator('.ticket-panel');
      await write(cmd, 'ticket', ticket.locator('textarea'), ticket.locator('.send-key-hint'), 'Ticket words');
      await ticket.locator('.side-panel-close').click();
    }
    for (const cmd of [false, true]) {
      // What the last round answered or sent is kept in storage.
      await page.evaluate(() => localStorage.clear());
      const pick = () => page.evaluate(async (on) => (await import('/src/sendKey.ts')).setCmdReturnSends(on), cmd);

      // A thread beside the channel, on a page of its own: its chat is a fixture's.
      const chat = page;
      page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
      page.on('pageerror', noteError);
      await page.route('**/dev/voice-events.json*', (r) => r.fulfill({ contentType: 'application/javascript', body: 'export default [];' }));
      await seedThread(page, [], { answered: true });
      await open('silent&voice&signedin=1&update=none');
      await page.locator('.thread [data-msg]').first().waitFor({ state: 'attached' });
      await pick();
      await record(page, { type: 'reply', id: 'q148', at: Date.now(), file: 'q.md', seq: null, is_final: true, text: 'An answer to go on from.' });
      await page.evaluate(async () => {
        const [{ replyTo }, { selectedProject }] = await Promise.all([import('/src/components/composer.ts'), import('/src/app.ts')]);
        replyTo(selectedProject(), { id: 'q148', source: 'q148', from: 'Concierge', text: 'An answer to go on from.' });
      });
      const thread = page.locator('.thread-panel .vc');
      await write(cmd, 'thread', thread.locator('.vc-text'), thread.locator('.send-key-hint'), 'Thread words');
      await page.close();
      page = chat;

      // The popover over a selection.
      await open('signedin=1&silent=1&update=none');
      await pick();
      await page.evaluate(async () => {
        const { state } = await import('/src/app.ts');
        const { openPopover } = await import('/src/drag/popover.ts');
        openPopover(state.projects[0], { left: 300, top: 60, right: 700, bottom: 120 }, '[Selected in Yoke]\nsome words', () => {});
      });
      const pop = page.locator('.yk-pop .vc');
      await pop.locator('.vc-send').waitFor();
      await write(cmd, 'popover', pop.locator('.vc-text'), pop.locator('.send-key-hint'), 'Popover words');

      // The agents' thread.
      await open('signedin=1&silent=1&update=none&agentchats');
      await pick();
      await openAgentLog(page);
      const log = page.locator('.agent-thread-compose');
      await write(cmd, 'agents-thread', log.locator('textarea'), log.locator('.send-key-hint'), '@AP @app agents');

      // A task's message box, at the foot of its card.
      await open('filed&update=none');
      await pick();
      await page.locator('.view-toggle button[aria-label^="Build"]').click();
      await page.locator('.board .card:not(.epic-card)', { hasText: 'Mock data for the board' }).first().click();
      const task = page.locator('.drawer .card-composer');
      await task.waitFor();
      await write(cmd, 'task', task.locator('.vc-text'), task.locator('.send-key-hint'), 'Task words');
      await page.locator('.drawer .discussion-line', { hasText: 'Task words one' }).first().waitFor();

      // An Inbox card's talk with the lead.
      await open('asks&signedin=1&update=none');
      await pick();
      await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
      await page.locator("section[aria-label='Needs you'] .inbox-item").first().click();
      const card = page.locator('.inbox-card');
      await card.getByRole('button', { name: 'Discuss' }).click();
      await write(cmd, 'inbox-card', card.locator('.card-chat textarea'), card.locator('.send-key-hint'), 'Card words');

      // A direct message.
      await open('signedin=1&silent=1&update=none&relay=up&people&dms');
      await pick();
      await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
      await page.locator('section[aria-label="Direct messages"] .inbox-item').first().click();
      const dm = page.locator('aside.dm-panel');
      await write(cmd, 'direct', dm.locator('textarea'), dm.locator('.send-key-hint'), 'Direct words');
      await dm.locator('.dm-line.mine', { hasText: 'Direct words one' }).waitFor();
    }

    // The choice outlives a reload.
    await page.evaluate(async () => { localStorage.clear(); (await import('/src/sendKey.ts')).setCmdReturnSends(true); });
    await open('hooli=1&signedin=1&silent=1&update=none');
    assert.equal((await page.locator('.composer-wrap .send-key-hint').innerText()).trim(), CMD);

    // In a window up to 640px high the line makes room for an open terminal or sketch, and comes back after.
    await page.evaluate(() => localStorage.clear());
    await open('asks&demochannels&update=none&silent=1');
    await page.locator('.channels li', { hasText: 'Launch' }).first().click();
    // WebKit draws a frame before the chat's narrow layout, with the line 0px wide: shown needs a width, hidden the rule.
    const shows = (on, when) => page.waitForFunction((on) => {
      const line = document.querySelector('.composer-wrap .send-key-hint');
      return !!line && (on ? line.getBoundingClientRect().width > 0 : getComputedStyle(line).display === 'none');
    }, on, { timeout: 3000 }).catch(() => assert.fail(`${engine.name()}: the line under the message box isn't ${on ? 'shown' : 'hidden'} ${when}`));
    await page.setViewportSize({ width: 760, height: 520 });
    await shows(true, 'in the smallest window');
    const makesRoom = async (what) => {
      await shows(false, `for ${what} in the smallest window`);
      await page.screenshot({ path: `${out}/${engine.name()}-short-${what}.png` });
      await page.setViewportSize({ width: 760, height: 640 });
      await shows(false, `for ${what} at 640px`);
      await page.setViewportSize({ width: 760, height: 641 });
      await shows(true, `beside ${what} at 641px`);
      await page.setViewportSize({ width: 760, height: 520 });
    };
    const terminal = page.locator('.composer-wrap button[aria-label="Terminal"]');
    await terminal.click();
    await page.locator('.term-drawer').waitFor();
    await makesRoom('terminal');
    await terminal.click();
    await page.locator('.term-drawer').waitFor({ state: 'detached' });
    await shows(true, 'once the terminal is closed');
    await page.locator('[aria-label="Draw on a canvas"]').click();
    await page.locator('.inline-sketch .excalidraw').waitFor({ timeout: 20000 });
    await page.getByRole('button', { name: 'Collapse sketch back above the message box' }).click();
    await makesRoom('sketch');
    await page.locator('.inline-sketch').getByRole('button', { name: 'Keep draft' }).click();
    await page.locator('.inline-sketch').waitFor({ state: 'detached' });
    await shows(true, 'once the sketch is closed');
    await page.setViewportSize({ width: 1280, height: 860 });

    // An invited person has no Settings: the account menu has the choice.
    await page.evaluate(() => localStorage.clear());
    await open('mode=guest&signedin=1&update=none&silent=1');
    await page.locator('.account > button').first().click();
    const item = page.getByRole('menuitemcheckbox', { name: 'Send messages with ⌘Return' });
    assert.equal(await item.getAttribute('aria-checked'), 'false');
    await item.click();
    assert.equal(await item.getAttribute('aria-checked'), 'true');
    await page.screenshot({ path: `${out}/${engine.name()}-guest-menu.png` });
    await page.keyboard.press('Escape');
    const guest = page.locator('.composer-wrap .vc');
    await write(true, 'guest', guest.locator('.vc-text'), guest.locator('.send-key-hint'), 'Guest words');

    assert.deepEqual(errors, []);
    console.log('ok', engine.name());
  } finally {
    await browser.close();
  }
}
