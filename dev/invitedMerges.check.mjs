// Headless check of Settings → Autonomy → Fine-tune this level in the mock: merging what
// invited people ask for is on by default at every level, and stays off once turned off and saved.
//   python3 scripts/check-ui.py -- node dev/invitedMerges.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { openSettings } from './settings.mjs';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 1100 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(process.env.YOKE_MOCK_URL);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(() => localStorage.removeItem('yoke-mock-risk-levels'));
  await openSettings(page);
  const slider = page.getByRole('slider', { name: 'How autonomous should Yoke be?' });
  await slider.waitFor();
  const level = (i) => slider.evaluate((el, v) => { el.value = String(v); el.dispatchEvent(new Event('input', { bubbles: true })); }, i);
  const box = page.getByRole('checkbox', { name: 'Merge what invited people ask for without asking me' });
  const section = page.locator('section.autonomy');
  await level(3);
  await page.getByText('Fine-tune this level', { exact: true }).click();
  assert.deepEqual([await box.isChecked(), await box.isDisabled()], [true, false], 'on by default below YOLO too');
  await section.screenshot({ path: `${out}/invited-merges-senior-after.png` });
  await level(4);
  assert.deepEqual([await box.isChecked(), await box.isDisabled()], [true, false], 'on by default at YOLO');
  await section.screenshot({ path: `${out}/invited-merges-yolo-after.png` });
  await box.uncheck();
  await page.getByText('Merges invited people ask for: wait for you').waitFor();
  await page.getByRole('button', { name: 'Save autonomy' }).click();
  await page.getByText('Saved autonomy.').waitFor();
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('yoke-mock-risk-levels')).owner_merges), false);
  await section.screenshot({ path: `${out}/invited-merges-off-after.png` });
  await page.reload();
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await openSettings(page);
  await page.getByText('Merges invited people ask for: wait for you').waitFor();
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
