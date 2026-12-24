// Headless check: the gear of the channel on screen puts its settings in front of a side panel already
// open, which is back once they close; a panel opened after them comes in front.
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

  // These agents have said nothing to each other, so Search doesn't list their log.
  await page.evaluate(async () => (await import('/src/components/agentChatLogPanel.ts')).openAgentChatLog((await import('/src/app.ts')).state.selected));
  await only('agent-chat-log');
  await page.screenshot({ path: `${out}/settings-front-1-log.png` });
  await gear.click();
  await only('channel-settings');
  await page.screenshot({ path: `${out}/settings-front-2-gear.png` });
  await page.keyboard.press('Escape');
  await only('agent-chat-log');

  // A conversation opened over the settings shows, not the log they covered; closing it shows them.
  await gear.click();
  await only('channel-settings');
  await page.evaluate(async () => { const { openDm } = await import('/src/dm.ts'); openDm('01SEEDLOCAL', 'm0'); });
  await only('dm');
  await page.screenshot({ path: `${out}/settings-front-3-conversation.png` });
  await panel('dm').locator('.side-panel-close').click();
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
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
