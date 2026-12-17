// Headless check of steering a busy agent from the mock's composer with ⌥↩.
//   python3 scripts/check-ui.py -- node dev/steer.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(process.env.YOKE_MOCK_URL);
  await page.locator('html[data-mock-ready]').waitFor();
  const box = page.locator('.composer-wrap .vc-text');
  await box.waitFor();
  assert.match(await box.evaluate((el) => el.placeholder), /⌥↩ to steer one mid-task$/);
  await page.locator('.composer-wrap').screenshot({ path: `${out}/1-placeholder.png` });
  await box.click();
  await box.fill('@mock use the v2 endpoint instead');
  await page.keyboard.press('Escape');
  await box.press('Alt+Enter');
  const note = page.locator('.working.steered').last();
  await note.waitFor();
  assert.equal(await note.textContent(), "Steered: typed into mock's current work");
  assert.equal(await box.evaluate((el) => el.value), '');
  await page.screenshot({ path: `${out}/2-steered.png` });
  await box.fill('@mock FAILPRESS keep going');
  await page.keyboard.press('Escape');
  await box.press('Alt+Enter');
  await page.locator('.working.slow.steered').waitFor();
  await page.screenshot({ path: `${out}/3-enter-failed.png` });
  await box.fill('a note for the Concierge');
  await box.press('Alt+Enter');
  await page.getByText('Steer goes to one agent').waitFor();
  assert.equal(await box.evaluate((el) => el.value), 'a note for the Concierge');
  await page.screenshot({ path: `${out}/4-refused.png` });
  await box.fill('@ops yes');
  await page.keyboard.press('Escape');
  await box.press('Alt+Enter');
  await page.getByText('ops is waiting on a question or is blocked').waitFor();
  assert.equal(await box.evaluate((el) => el.value), '@ops yes');
  await page.screenshot({ path: `${out}/5-blocked-refused.png` });
  // As a guest: an Owner steers through the host's app; a Collaborator is told only Owners can.
  for (const access of ['owner', 'collaborator']) {
    const url = new URL(process.env.YOKE_MOCK_URL);
    url.searchParams.set('mode', 'guest');
    url.searchParams.set('access', access);
    await page.goto(url.href);
    await page.locator('html[data-mock-ready]').waitFor();
    const guestBox = page.locator('.composer-wrap .vc-text');
    await guestBox.waitFor();
    if (access === 'owner') assert.match(await guestBox.evaluate((el) => el.placeholder), /⌥↩ to steer one mid-task$/);
    await guestBox.fill('@mock use the v2 endpoint instead');
    await page.keyboard.press('Escape');
    await guestBox.press('Alt+Enter');
    if (access === 'owner') {
      await page.locator('.working.steered').last().waitFor();
      assert.equal(await guestBox.evaluate((el) => el.value), '');
    } else {
      await page.getByText('Only an Owner can steer').waitFor();
      assert.equal(await guestBox.evaluate((el) => el.value), '@mock use the v2 endpoint instead');
    }
    await page.screenshot({ path: `${out}/6-guest-${access}.png` });
  }
  assert.deepEqual(errors, []);
  console.log('steer check passed');
} finally {
  await browser.close();
}
