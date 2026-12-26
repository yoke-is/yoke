// Headless check: Help's Create ticket opens the ticket panel beside the chat, its box starting with
// "I need support for...". Nothing is made until Send; then the panel says "Created ticket #42" with
// the number (which opens the ticket's page) and a button that copies its link, and support's answer
// shows under yours. @-mentioning someone in Yoke's support group starts a ticket to them, and nothing
// goes into the project's chat. Failing words show in the panel and keep the draft.
//   python3 scripts/check-ui.py -- node dev/supportTicket.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const LINK = 'https://yoke.is/support/t/#0123456789abcdef0123456789abcdef0123456789abcdef';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(process.env.YOKE_MOCK_URL).origin });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached', timeout: 90_000 });
  await page.evaluate(async () => {
    const app = await import('/src/app.ts');
    app.setMode({ kind: 'view' });
    app.setView('chat');
    await (await import('/src/chat.ts')).startHelp(app.selectedProject());
  });
  const offers = page.locator('.help-offers').last();
  await offers.getByRole('button', { name: 'Create ticket' }).waitFor();
  const thread = async () => page.locator('.thread-box').innerText();
  const before = await thread();
  await offers.getByRole('button', { name: 'Create ticket' }).click();

  const panel = page.locator('aside.ticket-panel');
  await panel.waitFor();
  const box = panel.locator('textarea.ticket-box');
  assert.equal(await box.inputValue(), 'I need support for...');
  assert.equal(await panel.locator('.side-panel-head h3').innerText(), 'New ticket');
  assert.equal(await panel.locator('.ticket-who-reads').innerText(), "Yoke's support team reads this on yoke.is and answers here.");
  assert.equal(await panel.locator('.ticket-number').count(), 0, 'no number before Send');
  await page.screenshot({ path: `${out}/ticket-1-new${tag}.png` });

  await box.fill('I need support for my agents, which stopped after the update');
  await panel.getByRole('button', { name: 'Create ticket' }).click();
  const pill = panel.locator('button.ticket-number');
  await pill.waitFor();
  assert.equal((await panel.locator('.ticket-created').innerText()).replace(/\s+/g, ' '), 'Created ticket #42 Copy link');
  assert.equal(await panel.locator('.side-panel-head h3').innerText(), 'I need support for my agents, which stopped after the update');
  assert.equal(await box.inputValue(), '', 'the words that went are cleared');
  assert.deepEqual(await panel.locator('.ticket-who').allInnerTexts().then((w) => w.map((x) => x.split(',')[0])), ['You']);
  await page.screenshot({ path: `${out}/ticket-2-created${tag}.png` });

  const opened = await page.evaluate(async () => {
    window.__urls = [];
    const mock = window.__TAURI_INTERNALS__;
    const invoke = mock.invoke.bind(mock);
    mock.invoke = (cmd, args, o) => { if (cmd === 'open_url') { window.__urls.push(args.url); return Promise.resolve(); } return invoke(cmd, args, o); };
    return true;
  });
  assert.ok(opened);
  await pill.click();
  assert.deepEqual(await page.evaluate(() => window.__urls), [LINK], 'the number opens the ticket page');
  await panel.getByRole('button', { name: 'Copy link' }).click();
  await panel.getByRole('button', { name: 'Copied' }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), LINK);

  // Support's answer arrives on the next read; an answer of yours goes into the same ticket.
  await page.evaluate(async () => (await import('/src/supportTicket.ts')).refreshTicket());
  await panel.locator('.ticket-line:not(.mine)').waitFor();
  assert.equal(await panel.locator('.ticket-status').innerText(), 'Support answered');
  await box.fill('Yoke 0.1.30');
  await box.press('Enter');
  await panel.locator('.ticket-line.mine').nth(1).waitFor();
  assert.deepEqual(await panel.locator('.ticket-who').allInnerTexts().then((w) => w.map((x) => x.split(',')[0])), ['You', 'Support', 'You']);
  assert.equal(await panel.locator('.ticket-status').innerText(), 'Waiting for support');
  await page.screenshot({ path: `${out}/ticket-3-conversation${tag}.png` });
  await page.setViewportSize({ width: 760, height: 860 });
  await page.screenshot({ path: `${out}/ticket-4-narrow${tag}.png` });
  await page.setViewportSize({ width: 1280, height: 860 });
  assert.equal(await thread(), before, 'nothing was added to the main chat');

  // The @ menu offers Yoke's support group; picking a member starts a ticket to them.
  await panel.locator('.side-panel-close').click();
  await panel.waitFor({ state: 'detached' });
  const composer = page.locator('.composer-wrap .vc-text');
  await composer.click();
  await composer.pressSequentially('@ada');
  const row = page.locator('.mentions .mention-row').filter({ hasText: 'Ada Park' }).first();
  await row.waitFor();
  assert.match(await row.innerText(), /Yoke support/);
  await page.screenshot({ path: `${out}/ticket-5-mention${tag}.png` });
  await row.click();
  await panel.waitFor();
  assert.equal(await box.inputValue(), 'Hi Ada Park, I need support for...');
  assert.ok(!(await composer.evaluate((el) => el.value ?? el.textContent)).includes('@ada'), 'the mention left the draft');
  await page.screenshot({ path: `${out}/ticket-6-from-mention${tag}.png` });

  // Another member picked while that box is untouched: it is addressed to them instead.
  const pick = async (typed, name) => {
    await composer.click();
    await composer.pressSequentially(typed);
    await page.locator('.mentions .mention-row').filter({ hasText: name }).first().click();
  };
  const asked = panel.locator('.ticket-asked');
  await pick('@sam', 'Sam Ortiz');
  await page.waitForFunction(() => document.querySelector('textarea.ticket-box').value === 'Hi Sam Ortiz, I need support for...');
  assert.equal(await asked.isVisible(), false);
  // The person's own words stay, and the panel says so.
  await box.fill('My agents stopped');
  await pick('@ada', 'Ada Park');
  await asked.waitFor();
  assert.equal(await asked.innerText(), 'Your draft is still here. To start over, close this panel.');
  assert.equal(await box.inputValue(), 'My agents stopped');
  await panel.getByRole('button', { name: 'Create ticket' }).click();
  await pill.waitFor();
  assert.equal(await asked.isVisible(), false, 'the note goes with the Send');
  await pick('@ada', 'Ada Park');
  await asked.waitFor();
  assert.equal(await asked.innerText(), 'Ticket #42 is open here. To start another, copy its link, then close this panel.');
  await page.screenshot({ path: `${out}/ticket-8-asked-again${tag}.png` });

  // Each other panel opened over the ticket shows, and gives the ticket back when it closes; a
  // ticket asked for while one of them is open takes its place.
  const shown = () => page.evaluate(() => [...document.querySelectorAll('aside.side-panel')].filter((e) => e.offsetParent).map((e) => e.classList.contains('ticket-panel') ? 'ticket' : 'other').join());
  const settle = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 100))));
  const others = {
    dm: async () => { const app = await import('/src/app.ts'); (await import('/src/dm.ts')).openDm(app.selectedProject().id, 'someone'); },
    log: async () => { const app = await import('/src/app.ts'); (await import('/src/components/agentChatLogPanel.ts')).openAgentChatLog(app.selectedProject().id); },
    person: async () => { const app = await import('/src/app.ts'); (await import('/src/components/personPanel.ts')).togglePersonPanel(app.selectedProject(), { id: 'm1', name: 'Mark', role: 'guest' }); },
    agent: async () => { const app = await import('/src/app.ts'); (await import('/src/components/agentPanel.ts')).openAgentPanel(app.selectedProject(), 'reviewer'); },
  };
  for (const [name, open] of Object.entries(others)) {
    await page.evaluate(open);
    await settle();
    assert.equal(await shown(), 'other', `${name} opened later shows`);
    await pick('@ada', 'Ada Park');
    await settle();
    assert.equal(await shown(), 'ticket', `a ticket asked for takes ${name}'s place`);
    await page.evaluate(open);
    await settle();
    await page.locator('aside.side-panel .side-panel-close').click();
    await settle();
    assert.equal(await shown(), 'ticket', `the ticket is back once ${name} closes`);
  }

  // So does a task opened over it.
  await page.evaluate(async () => { const app = await import('/src/app.ts'); (await import('/src/components/chatTaskPanel.ts')).openChatTask(app.selectedProject().id, 'task-7k2.4'); });
  await settle();
  assert.equal(await panel.count(), 0, 'a task opened later covers the ticket');
  await page.evaluate(async () => { (await import('/src/components/chatTaskPanel.ts')).clearChatTask(); (await import('/src/app.ts')).render(); });
  await settle();
  assert.equal(await shown(), 'ticket', 'the ticket is back once the task closes');

  // With the agents panel folded away, a ticket takes the side without unfolding it.
  await panel.locator('.side-panel-close').click();
  await panel.waitFor({ state: 'detached' });
  const agents = page.locator('aside.panel');
  const unfold = page.getByRole('button', { name: /^Open the agents panel/ });
  await page.evaluate(async () => { (await import('/src/components/panes.ts')).setAgentsPanelCollapsed(true); (await import('/src/app.ts')).render(); });
  await unfold.waitFor();
  assert.equal(await agents.count(), 0, 'the agents panel is folded');
  await pick('@ada', 'Ada Park');
  await settle();
  assert.equal(await shown(), 'ticket', 'the ticket shows');
  assert.equal(await unfold.count(), 0, "the ticket has the folded panel's place, so no button offers it");
  await panel.locator('.side-panel-close').click();
  await unfold.waitFor();
  assert.equal(await agents.count(), 0, 'the agents panel is still folded once the ticket closes');
  await page.evaluate(async () => { (await import('/src/components/panes.ts')).setAgentsPanelCollapsed(false); (await import('/src/app.ts')).render(); });

  // A channel's settings and the ticket take turns the same way.
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&update=none&members=3&demochannels&calm&silent&relay=up`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached', timeout: 90_000 });
  await page.locator('.channel-row[data-channel="c-launch"]').click();
  const gear = page.locator('button.channel-settings');
  await gear.click();
  await settle();
  assert.equal(await shown(), 'other');
  await pick('@ada', 'Ada Park');
  await settle();
  assert.equal(await shown(), 'ticket', "a ticket asked for takes the settings' place");
  await gear.click();
  await settle();
  assert.equal(await shown(), 'other', "a channel's settings opened later show");
  await page.locator('aside.side-panel .side-panel-close').click();
  await settle();
  assert.equal(await shown(), 'ticket', 'the ticket is back once the settings close');

  // A failure says why in the panel and keeps the draft.
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&update=none&support=fail`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached', timeout: 90_000 });
  await page.evaluate(async () => {
    const app = await import('/src/app.ts');
    app.setMode({ kind: 'view' });
    app.setView('chat');
    (await import('/src/supportTicket.ts')).startTicket(app.selectedProject(), 'I need support for...');
  });
  await panel.waitFor();
  await box.fill('I need support for sign-in');
  await panel.getByRole('button', { name: 'Create ticket' }).click();
  await panel.locator('.ticket-error').filter({ hasText: "Support on yoke.is can't be reached right now. Try again in a few minutes." }).waitFor();
  assert.equal(await box.inputValue(), 'I need support for sign-in');
  await page.screenshot({ path: `${out}/ticket-7-failed${tag}.png` });

  // A ticket whose link was replaced on yoke.is: the panel says so and what to do, whether an answer
  // or only the next read is refused, and keeps the conversation and an answer that couldn't go.
  const replaced = async () => {
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&update=none&support=replaced`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached', timeout: 90_000 });
    await page.evaluate(async () => {
      const app = await import('/src/app.ts');
      app.setMode({ kind: 'view' });
      app.setView('chat');
      (await import('/src/supportTicket.ts')).startTicket(app.selectedProject(), 'My agents stopped');
    });
    await panel.waitFor();
    await panel.getByRole('button', { name: 'Create ticket' }).click();
    await pill.waitFor();
    assert.equal(await panel.locator('.ticket-error').isVisible(), false);
    assert.equal(await panel.locator('.ticket-copy').count(), 1);
    assert.equal(await panel.locator('.ticket-link-note').count(), 1);
  };
  const linkNotOffered = async () => {
    assert.equal(await panel.locator('.ticket-copy').count(), 0, 'a dead link is not offered to copy');
    assert.equal(await panel.locator('.ticket-link-note').count(), 0, 'nor said to open the ticket');
    assert.equal(await pill.innerText(), '#42');
  };
  const dead = panel.locator('.ticket-error').filter({ hasText: "This ticket's link no longer works. If you replaced it, open the ticket from Your tickets on yoke.is." });
  await replaced();
  await page.evaluate(async () => (await import('/src/supportTicket.ts')).refreshTicket());
  await dead.waitFor();
  assert.equal(await panel.locator('.ticket-line').count(), 1, 'the conversation stays');
  await linkNotOffered();
  await replaced();
  await box.fill('Any news?');
  await box.press('Enter');
  await dead.waitFor();
  assert.equal(await box.inputValue(), 'Any news?');
  await linkNotOffered();
  await page.screenshot({ path: `${out}/ticket-9-link-replaced${tag}.png` });
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
