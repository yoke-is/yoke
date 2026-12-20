// Headless check of Settings → Autonomy's limit on requests from others per agent per day in the
// mock: 50 to start, a new number saves at once and says what applies, Off takes the limit away,
// and Undo puts the last one back.
//   python3 scripts/check-ui.py -- node dev/requestCap.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { openSettings } from './settings.mjs';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(process.env.YOKE_MOCK_URL);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(() => localStorage.removeItem('yoke-mock-request-cap'));
  await openSettings(page);
  const field = page.locator('.request-cap');
  const limit = field.locator('input.request-cap-limit');
  const help = field.locator('p.help').first();
  await help.getByText('takes 50 requests a day').waitFor();
  assert.equal(await limit.inputValue(), '50');
  assert.equal(await field.locator('button.request-cap-undo').isHidden(), true);
  await field.scrollIntoViewIfNeeded();
  await field.screenshot({ path: `${out}/1-default.png` });
  await limit.fill('2');
  await limit.dispatchEvent('change');
  await help.getByText('takes 2 requests a day').waitFor();
  await field.screenshot({ path: `${out}/2-two.png` });
  await field.locator('input.request-cap-off').check();
  await help.getByText('Off: agents on your own Claude or Codex sign-in').waitFor();
  assert.equal(await limit.isDisabled(), true);
  await field.screenshot({ path: `${out}/3-off.png` });
  await field.locator('button.request-cap-undo').click();
  await help.getByText('takes 2 requests a day').waitFor();
  assert.equal(await limit.isDisabled(), false);
  await limit.fill('0');
  await limit.dispatchEvent('change');
  await field.getByText('Pick a number from 1 to 10000, or Off.').waitFor();
  await field.screenshot({ path: `${out}/4-refused.png` });
  // Off since before Settings opened: unticking it offers 50, which saves.
  await page.evaluate(() => localStorage.setItem('yoke-mock-request-cap', JSON.stringify([{ before: 50, after: null }])));
  await page.reload();
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await openSettings(page);
  await help.getByText('Off: agents on your own Claude or Codex sign-in').waitFor();
  assert.equal(await limit.isDisabled(), true);
  await field.locator('input.request-cap-off').uncheck();
  await help.getByText('takes 50 requests a day').waitFor();
  assert.equal(await limit.inputValue(), '50');
  assert.equal(await limit.isDisabled(), false);
  await field.screenshot({ path: `${out}/5-off-then-on.png` });
  assert.deepEqual(errors, []);
  console.log('request cap: OK');
} finally {
  await browser.close();
}
