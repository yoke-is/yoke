// Run with: python3 scripts/check-ui.py --timeout 300 -- node dev/ownerAgentAsks.check.mjs OUT_DIR
// A message to an Owner's own agent, in Chromium and WebKit, with stand-in people and agents: the @
// menu offers the agent to the one who runs the project and to an invited person, the box says who
// the message goes to, and it goes to that agent alone, but not from a thread. The
// agent's own person gets a card with Approve and Deny, in the chat and in the Inbox, and can add
// an agent only the project's list has. Fine-tune's switch starts at the level's own answer.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright-core';
import { openSettings } from './settings.mjs';
import { openReplies } from './threadFixture.mjs';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Start this check with check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });

const flat = (s) => s.replace(/\s+/g, ' ').trim();
for (const type of [chromium, webkit]) {
  const name = type.name();
  const browser = await type.launch({ headless: true });
  try {
    const errors = [];
    const opened = async (query) => {
      const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2, colorScheme: 'light' });
      page.setDefaultTimeout(15_000);
      page.on('pageerror', (e) => errors.push(e.message));
      const u = new URL(process.env.YOKE_MOCK_URL);
      u.search = new URLSearchParams({ relay: 'up', silent: '1', update: 'none', ...query });
      await page.goto(u.href);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      return page;
    };
    const shot = (target, what) => target.screenshot({ path: join(output, `${what}-${name}.png`), animations: 'disabled' });
    const calls = (page) => page.evaluate(() => window.mockOwnerAgentCalls);

    for (const [who, query, member, person] of [
      ['host', { members: '3', owneragent: '1' }, 'm0', 'Sam Ortiz'],
      ['guest', { mode: 'guest', access: 'collaborator', guestowneragent: '1' }, 'm-ana', 'Ana Ruiz'],
    ]) {
      const page = await opened(query);
      await page.locator('.owner-agents-group').waitFor();
      const box = page.locator('.vc-text');
      await box.click();
      await page.keyboard.type('@fin');
      const row = page.locator('.mentions li', { hasText: '@finch' });
      await row.waitFor();
      assert.equal(flat(await row.innerText()), `@finch ${person}'s agent`);
      await shot(page.locator('main'), `owner-agent-menu-${who}`);
      await page.keyboard.press('Enter');
      await page.keyboard.type('check the signup page');
      await page.getByText(`Goes to finch (${person}'s agent)`, { exact: true }).waitFor();
      await shot(page.locator('.vc-box'), `owner-agent-draft-${who}`);
      await page.evaluate(() => {
        window.roomChanges = [];
        const t = window.__TAURI_INTERNALS__;
        return t.invoke('plugin:event|listen', { event: 'guest-changed', target: { kind: 'Any' }, handler: t.transformCallback((e) => window.roomChanges.push(e.payload)) });
      });
      await page.keyboard.press('Enter');
      const note = page.getByText('Waiting for Sam Ortiz to approve this for finch.');
      await note.waitFor();
      // A joined project's window reads its chat again on this; without it, only its look every 15 s does.
      if (who === 'guest') assert.deepEqual(await page.evaluate(() => window.roomChanges), ['01SEEDLOCAL'], 'the room says it changed, once');
      assert.deepEqual(await calls(page), [['ask', member, 'finch', '@finch check the signup page', null]]);
      await shot(page.locator('main'), `owner-agent-sent-${who}`);
      // One that is refused comes back to the box with the reason.
      await box.click();
      await page.keyboard.type('@finch MOCK-REFUSE');
      await page.keyboard.press('Enter');
      await page.getByText("Sam Ortiz's agent can't take messages until Sam Ortiz opens the newest Yoke.").first().waitFor();
      assert.equal(flat(await box.innerText()), '@finch MOCK-REFUSE');
      // In a thread, words that only mention it go on there, and ones that start with its name are refused.
      await box.fill('');
      await page.keyboard.type('What did we find?');
      await page.keyboard.press('Enter');
      const thread = await openReplies(page, 'What did we find?');
      const reply = thread.locator('.composer-wrap .vc-text');
      await reply.click();
      await page.keyboard.type('That matches what @finch found.');
      await page.keyboard.press('Enter');
      await thread.locator('[data-msg]', { hasText: 'That matches what' }).first().waitFor();
      await page.waitForFunction(() => !/That matches/.test(document.querySelector('.thread-panel .composer-wrap .vc-text')?.value ?? ''));
      await reply.click();
      await page.keyboard.type('@finch check the signup page');
      await page.keyboard.press('Enter');
      await page.getByText("@finch can't be asked in a thread. Write to it in the channel instead.").first().waitFor();
      assert.equal(flat(await reply.innerText()), '@finch check the signup page');
      assert.equal((await calls(page)).length, 1, 'neither went to the agent');
      await shot(page, `owner-agent-thread-${who}`);
      await page.close();
    }

    // The agent's own person, who only joined this project: the card is in its chat.
    const page = await opened({ mode: 'guest', access: 'owner', myagents: '1', unclaimed: '1', agentasks: '1' });
    const cards = page.locator('.agent-ask');
    await cards.nth(1).waitFor();
    const first = cards.first();
    assert.match(flat(await first.innerText()), /^Kim Lee wrote to probe, your agent @probe can you check the signup page on a phone\? probe starts on it only once you approve · held 4 min ago Approve Deny$/);
    console.log(`${name}: ${JSON.stringify(await first.ariaSnapshot())}`);
    await first.scrollIntoViewIfNeeded();
    await shot(first, 'agent-ask-card');
    await shot(page, 'agent-ask-chat');
    // The words show as written, line by line.
    assert.equal(await cards.nth(1).locator('.question').innerText(), '@probe MOCK-REFUSE\nIt has two lines.');
    await cards.nth(1).getByRole('button', { name: 'Deny' }).click();
    await cards.nth(1).getByRole('alert').getByText('Everything is stopped. Resume, then try again.').waitFor();
    await shot(cards.nth(1), 'agent-ask-failed');
    await first.getByRole('button', { name: 'Approve' }).click();
    await page.locator('.agent-ask', { hasText: 'Kim Lee' }).waitFor({ state: 'detached' });
    assert.deepEqual(await calls(page), [['answer', 'ask-1', true]]);

    const kestrel = page.locator('.owner-offer', { hasText: 'kestrel' });
    assert.equal(flat(await kestrel.innerText()), "kestrel Add Withdraw In this project, but it can't take messages until you add it from this Mac.");
    await shot(page.locator('.owner-agents-group'), 'owner-offer-add');
    await kestrel.getByRole('button', { name: 'Add', exact: true }).click();
    await kestrel.getByText("In this project. Yoke can't see what it's doing yet.").waitFor();
    assert.equal(await kestrel.locator('.owner-offer-add').count(), 0);

    await page.getByRole('button', { name: /^Add agents to / }).first().click();
    const dialog = page.locator('.dialog[aria-label="Add agents to Yoke"]');
    await dialog.waitFor();
    const text = flat(await dialog.innerText());
    assert.doesNotMatch(text, /can't send it messages/);
    assert.match(text, /People there can write to it with @ and its name; Settings → Autonomy says whether each message waits for your Approve\./);
    await shot(dialog, 'add-agents-note');
    // Its link goes to the switch, for someone who only joined the project too.
    await dialog.getByRole('link', { name: 'Settings → Autonomy' }).click();
    await dialog.waitFor({ state: 'detached' });
    await page.getByText('Fine-tune this level', { exact: true }).click();
    await page.getByRole('checkbox', { name: 'Let people task my own agents without asking me' }).waitFor();
    await page.close();

    const settings = await opened({});
    await openSettings(settings);
    const slider = settings.getByRole('slider', { name: 'How autonomous should Yoke be?' });
    await slider.waitFor();
    const level = (i) => slider.evaluate((el, v) => { el.value = String(v); el.dispatchEvent(new Event('input', { bubbles: true })); }, i);
    const task = settings.getByRole('checkbox', { name: 'Let people task my own agents without asking me' });
    await level(3);
    await settings.getByText('Fine-tune this level', { exact: true }).click();
    assert.equal(await task.isChecked(), false, 'waits for its person below YOLO');
    await level(4);
    assert.equal(await task.isChecked(), true, 'starts at once at YOLO');
    await task.uncheck();
    await settings.getByText('Messages to your own agents: wait for you').waitFor();
    await task.scrollIntoViewIfNeeded();
    await shot(settings, 'fine-tune-others-task');
    await settings.close();
    assert.deepEqual(errors, []);
    console.log(`${name}: ok`);
  } finally {
    await browser.close();
  }
}
