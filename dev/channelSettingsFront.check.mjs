// Headless check: the gear of the channel on screen puts its settings in front of a side panel already
// open, which is back once they close; a panel opened after them comes in front. The gear and a
// conversation's row are marked open only while theirs is the panel on screen.
//   python3 scripts/check-ui.py -- node dev/channelSettingsFront.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?members=3&demochannels&calm&silent&relay=up&signedin=1&supportdm`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('.channel-row[data-channel="c-launch"]').click();
  const gear = page.locator('.channel-settings');
  const panel = (name) => page.locator(`.side-panel[data-panel="${name}"]`);
  const only = async (name) => {
    await panel(name).waitFor();
    assert.equal(await page.locator('.side-panel').count(), 1, `only ${name} has the column`);
  };

  const open = () => gear.getAttribute('aria-expanded');
  assert.equal(await open(), 'false');
  // These agents have said nothing to each other, so Search doesn't list their log.
  await page.evaluate(async () => (await import('/src/components/agentChatLogPanel.ts')).openAgentChatLog((await import('/src/app.ts')).state.selected));
  await only('agent-chat-log');
  await page.screenshot({ path: `${out}/settings-front-1-log.png` });
  await gear.click();
  await only('channel-settings');
  assert.equal(await open(), 'true');
  await page.screenshot({ path: `${out}/settings-front-2-gear.png` });
  await page.keyboard.press('Escape');
  await only('agent-chat-log');

  // A conversation opened over the settings shows, not the log they covered; closing it shows them.
  await gear.click();
  await only('channel-settings');
  await page.evaluate(async () => { const { openDm } = await import('/src/dm.ts'); openDm('01SEEDLOCAL', 'm0'); });
  await only('dm');
  assert.equal(await open(), 'false');
  await page.screenshot({ path: `${out}/settings-front-3-conversation.png` });
  await panel('dm').locator('.side-panel-close').click();
  await only('channel-settings');
  assert.equal(await open(), 'true');
  await panel('channel-settings').locator('.side-panel-close').click();
  await panel('channel-settings').waitFor({ state: 'detached' });

  // A conversation long enough to scroll: its row is marked only while it shows, and it comes back
  // at its newest message.
  await page.evaluate(async () => {
    const { openDm, sendDm, refreshDms } = await import('/src/dm.ts');
    openDm('01SEEDLOCAL', 'm0');
    for (let i = 0; i < 25; i++) await sendDm(`Line ${i}`);
    await refreshDms();
  });
  const row = page.locator('.dm-row[data-with="m0"]');
  const fromEnd = () => panel('dm').locator('.side-panel-body').evaluate((el) => [el.scrollHeight > el.clientHeight, Math.round(el.scrollHeight - el.clientHeight - el.scrollTop) <= 1]);
  await page.locator('.dm-row[data-with="m0"][aria-current="true"]').waitFor();
  assert.deepEqual(await fromEnd(), [true, true]);
  await gear.click();
  await only('channel-settings');
  assert.equal(await row.getAttribute('aria-current'), null);
  await panel('channel-settings').locator('.side-panel-close').click();
  await only('dm');
  assert.equal(await row.getAttribute('aria-current'), 'true');
  assert.deepEqual(await fromEnd(), [true, true]);
  await page.evaluate(async () => { const { openAgentChatLog } = await import('/src/components/agentChatLogPanel.ts'); openAgentChatLog('01SEEDLOCAL'); });
  await only('agent-chat-log');
  assert.equal(await row.getAttribute('aria-current'), null);
  await page.screenshot({ path: `${out}/settings-front-4-log-over-conversation.png` });
  await panel('agent-chat-log').locator('.side-panel-close').click();
  await only('dm');
  await panel('dm').locator('.side-panel-close').click();
  await panel('dm').waitFor({ state: 'detached' });

  // A task opened after the settings has the column until it closes.
  await gear.click();
  await only('channel-settings');
  await page.evaluate(async () => { const { openChatTask } = await import('/src/components/chatTaskPanel.ts'); openChatTask('01SEEDLOCAL', 'yoke-1', null); });
  await page.locator('.window.with-task-panel').waitFor();
  assert.equal(await page.locator('.side-panel').count(), 0);
  assert.equal(await open(), 'false');
  await page.screenshot({ path: `${out}/settings-front-5-task.png` });
  await page.evaluate(async () => { const { clearChatTask } = await import('/src/components/chatTaskPanel.ts'); const { render } = await import('/src/app.ts'); clearChatTask(); render(); });
  await only('channel-settings');
  await panel('channel-settings').locator('.side-panel-close').click();
  await panel('channel-settings').waitFor({ state: 'detached' });
  assert.equal(await page.locator('.side-panel').count(), 0);

  // The same with a conversation with the Yoke team, which belongs to no project.
  await gear.click();
  await only('channel-settings');
  await page.evaluate(async () => {
    const { clearForSupport } = await import('/src/components/supportDmPanel.ts');
    const { refreshSupport, writeToFounder } = await import('/src/supportDm.ts');
    await refreshSupport();
    clearForSupport();
    await writeToFounder('');
  });
  await only('support-dm');
  await gear.click();
  await only('channel-settings');
  await page.keyboard.press('Escape');
  await only('support-dm');

  // That conversation shows in every project. Settings open over it close when another is chosen, and
  // don't come back with the first.
  await gear.click();
  await only('channel-settings');
  const projects = await page.evaluate(async () => (await import('/src/app.ts')).state.projects.map((p) => p.id));
  const go = (id) => page.evaluate(async (id) => (await import('/src/app.ts')).select(id), id);
  await go(projects.find((id) => id !== '01SEEDLOCAL'));
  await only('support-dm');
  await go('01SEEDLOCAL');
  await gear.waitFor();
  await only('support-dm');
  assert.equal(await open(), 'false');
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
