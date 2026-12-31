// Headless check: messages with the Yoke team. The Inbox lists an unread answer from the team; its
// row opens the conversation beside the project, with no notice over its box. Help's Send DM opens
// the founder's conversation with its first words in the box, and Send adds the message there.
//   python3 scripts/check-ui.py -- node dev/supportDm.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&update=none&supportdm`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached', timeout: 90_000 });

  // The Inbox: one unread answer from DROdio, under its own heading.
  await page.evaluate(async () => {
    const app = await import('/src/app.ts');
    await (await import('/src/supportDm.ts')).refreshSupport();
    app.setMode({ kind: 'inbox' });
  });
  const section = page.locator('section[aria-label="Yoke team messages"]');
  await section.waitFor();
  const row = section.locator('button.support-inbox-item');
  assert.equal(await row.count(), 1);
  assert.match(await row.innerText(), /DROdio[\s\S]*Thanks! Glad it helps\. What would you change first\?/);
  await section.screenshot({ path: `${out}/support-dm-1-inbox${tag}.png` });

  // Its row opens the conversation beside the project, and it no longer counts as unread.
  await row.click();
  const panel = page.locator('.support-dm-panel');
  await panel.waitFor();
  assert.equal(await panel.locator('.side-panel-head h3').innerText(), 'DROdio');
  assert.doesNotMatch(await panel.innerText(), /yoke\.is|sealed|recalled/, 'no notice about who can read it');
  assert.match(await panel.locator('.support-dm-who').first().innerText(), /DROdio is on the Yoke team\./);
  assert.deepEqual(await panel.locator('.support-dm-line .dm-text').allInnerTexts(), [
    'Hey @DROdio, I wanted to share this with you: the Board feels great.',
    'Thanks! Glad it helps. What would you change first?',
  ]);
  assert.equal(await page.evaluate(async () => (await import('/src/supportDm.ts')).unreadSupportMessages().length), 0);
  await panel.screenshot({ path: `${out}/support-dm-2-conversation${tag}.png` });

  // Help's Send DM, from a fresh panel: DROdio, with the box's first words.
  await page.evaluate(async () => {
    const app = await import('/src/app.ts');
    (await import('/src/supportDm.ts')).closeSupport();
    app.setMode({ kind: 'view' });
    app.setView('chat');
    await (await import('/src/chat.ts')).startHelp(app.selectedProject());
  });
  await page.locator('.help-offers').last().getByRole('button', { name: 'Send DM' }).click();
  await panel.waitFor();
  const box = panel.locator('textarea.support-dm-box');
  assert.equal(await box.inputValue(), 'Hey @DROdio, I wanted to share this with you...');
  await box.fill('The Inbox could show the team here too.');
  await panel.locator('button.support-dm-send').click();
  await panel.locator('.support-dm-line .dm-text', { hasText: 'The Inbox could show the team here too.' }).waitFor();
  assert.equal(await box.inputValue(), '');
  await panel.screenshot({ path: `${out}/support-dm-3-sent${tag}.png` });

  // A member picked after @: their conversation takes the founder's place, and the @ leaves the draft.
  const composer = page.locator('.composer-wrap .vc-text');
  const value = () => composer.evaluate((el) => el.value ?? el.textContent);
  await composer.click();
  await composer.pressSequentially('Ask @ada');
  const member = page.locator('.mentions .mention-row').filter({ hasText: 'Ada Park' }).first();
  await member.waitFor();
  assert.match(await member.innerText(), /Yoke support/);
  await page.screenshot({ path: `${out}/support-dm-4-menu${tag}.png` });
  await member.click();
  await page.getByRole('complementary', { name: 'Conversation with Ada Park' }).waitFor();
  assert.equal(await panel.locator('.side-panel-head h3').innerText(), 'Ada Park');
  assert.match(await panel.locator('.support-dm-who').first().innerText(), /Ada Park is on the Yoke team\./);
  // Typed on without a click, the words go to Ada, never into the project's draft.
  await page.keyboard.type('Hi Ada');
  assert.equal(await box.inputValue(), 'Hi Ada');
  assert.equal((await value()).trim(), 'Ask');
  // Picked again with Enter while her conversation is open: the caret goes back to her box, after what is there.
  await composer.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' @ada');
  await member.waitFor();
  await page.keyboard.press('Enter');
  await member.waitFor({ state: 'hidden' });
  await page.keyboard.type(', hello');
  assert.equal(await box.inputValue(), 'Hi Ada, hello');
  assert.equal((await value()).trim(), 'Ask');
  assert.equal(await page.locator('aside.ticket-panel').count(), 0, 'no ticket starts');
  await page.screenshot({ path: `${out}/support-dm-5-from-mention${tag}.png` });
  await box.fill('Hi Ada, a question about the Board.');
  await panel.locator('button.support-dm-send').click();
  await panel.locator('.support-dm-line .dm-text', { hasText: 'a question about the Board' }).waitFor();
  assert.equal(await panel.locator('.support-dm-line').count(), 1, "nothing of the founder's conversation is in it");
  assert.equal(await page.evaluate(async () => (await import('/src/supportTicket.ts')).openTicket()), null);

  // yoke.is deleted the conversation (an admin did, or the yearly purge): the next message starts a
  // new one in the same panel, and what was typed meanwhile stays in the box.
  // Opened by its id, as from the Inbox, the window finds who to write to in the conversation.
  await page.evaluate(async () => {
    const dm = await import('/src/supportDm.ts');
    dm.openSupportConversation(dm.openConversation().id);
    const site = window.__TAURI_INTERNALS__;
    const mock = site.invoke.bind(site);
    let made = null;
    let ada = null;
    site.invoke = async (cmd, args) => {
      if (cmd === 'support_dm_send') {
        if (!args.to) throw { kind: 'account', message: "That person can't be reached here any more." };
        await new Promise((r) => setTimeout(r, 400));
        ada = args.to;
        made = { id: 50, from: 'me', body: args.message, created_at: new Date().toISOString() };
        return { ok: true, conversation: 9, message: 50 };
      }
      if (cmd === 'support_dm_list' && made) return { ok: true, member: null, conversations: [{ id: 9, as: 'user', with: { handle: ada, name: 'Ada Park' }, messages: [made] }], last: 50, next: null };
      return mock(cmd, args);
    };
  });
  await box.fill('Is this still the right place?');
  await panel.locator('button.support-dm-send').click();
  await box.fill('Is this still the right place? One more thing');
  await panel.locator('.support-dm-line .dm-text', { hasText: 'Is this still the right place?' }).waitFor({ timeout: 5000 });
  assert.equal(await panel.locator('.support-dm-line').count(), 1, 'only the new conversation shows');
  assert.equal(await panel.locator('.support-dm-error').isVisible(), false);
  assert.equal(await box.inputValue(), 'Is this still the right place? One more thing');
  assert.equal(await panel.locator('.side-panel-head h3').innerText(), 'Ada Park');
  await panel.screenshot({ path: `${out}/support-dm-6-started-again${tag}.png` });
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
