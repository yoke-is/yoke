// Headless check of a channel's settings panel: the gear on the channel on screen opens it beside
// the chat, Public/Private first; Private for chosen people saves; an invited person not chosen
// isn't shown a private channel. The gear also works while another side panel is open.
//   python3 scripts/check-ui.py -- node dev/channelSettings.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?members=3&demochannels&calm&silent&relay=up`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('.channel-row[data-channel="c-launch"]').click();
  // Only the channel on screen has a gear, and General never does.
  assert.equal(await page.locator('.channel-settings').count(), 1);
  await page.locator('.channel-settings').click();
  const side = page.locator('.channel-settings-panel');
  await side.waitFor();
  assert.equal(await side.locator('.side-panel-head h3').textContent(), 'launch');
  assert.equal(await side.locator('.channel-access-public').getAttribute('aria-pressed'), 'true');
  await page.screenshot({ path: `${out}/channel-settings-public.png` });
  await side.locator('.channel-access-private').click();
  const person = side.locator('.channel-person').first();
  await person.check();
  await page.screenshot({ path: `${out}/channel-settings-private.png` });
  await side.locator('.channel-settings-save').click();
  await side.waitFor({ state: 'detached' });
  const whom = await page.locator('.channel-row[data-channel="c-launch"] .channel-people').textContent();
  console.log('launch is now', whom);
  assert.match(whom, /^for you \+ 1$/);
  await page.screenshot({ path: `${out}/channel-settings-saved.png` });

  // The gear puts the settings in front of a panel already open, which is back once they close.
  const log = page.locator('.side-panel[data-panel="agent-chat-log"]');
  await page.locator('.agent-log-button').first().click();
  await log.waitFor();
  await page.screenshot({ path: `${out}/channel-settings-before-gear.png` });
  await page.locator('.channel-settings').click();
  await side.waitFor();
  assert.equal(await page.locator('.side-panel').count(), 1, 'one panel has the column');
  await page.screenshot({ path: `${out}/channel-settings-over-log.png` });
  await page.keyboard.press('Escape');
  await log.waitFor();
  assert.equal(await side.count(), 0);
  await log.locator('.side-panel-close').click();
  await log.waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);

  // An invited person (Sam) is shown only the channels they're in: hiring is for Bo alone.
  const guest = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  await guest.goto(`${process.env.YOKE_MOCK_URL}?mode=guest&demochannels&calm&silent&relay=up`);
  await guest.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await guest.locator('.channel-row').first().waitFor();
  const seen = await guest.locator('.channel-row .channel-name').allTextContents();
  console.log('Sam sees', JSON.stringify(seen));
  assert.ok(!seen.includes('hiring') && seen.includes('design'));
  assert.equal(await guest.locator('.channel-settings').count(), 0, 'an invited person has no gear');
  await guest.screenshot({ path: `${out}/channel-settings-guest.png` });
} finally {
  await browser.close();
}
