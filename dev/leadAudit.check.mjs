// Headless check of Settings → Autonomy's lead audit switch in the mock: off until the host turns
// it on, saved when they do, and kept after Settings opens again.
//   python3 scripts/check-ui.py -- node dev/leadAudit.check.mjs OUT_DIR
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
  await page.evaluate(() => localStorage.removeItem('yoke-mock-lead-audit'));
  await openSettings(page);
  const box = page.locator('section.autonomy input[name="lead_audit"]');
  await box.waitFor();
  await page.waitForFunction(() => !document.querySelector('input[name="lead_audit"]').disabled);
  assert.equal(await box.isChecked(), false, 'off by default');
  await page.locator('section.autonomy .lead-audit').screenshot({ path: `${out}/1-off.png` });
  await box.check();
  await page.waitForFunction(() => localStorage.getItem('yoke-mock-lead-audit') === 'true');
  await page.waitForFunction(() => !document.querySelector('input[name="lead_audit"]').disabled);
  assert.equal(await box.isChecked(), true);
  await page.locator('section.autonomy .lead-audit').screenshot({ path: `${out}/2-on.png` });
  await page.reload();
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await openSettings(page);
  await page.waitForFunction(() => document.querySelector('input[name="lead_audit"]')?.checked === true);
  await page.locator('section.autonomy').screenshot({ path: `${out}/3-autonomy.png` });
  assert.deepEqual(errors, []);
  console.log('lead audit switch: ok');
} finally {
  await browser.close();
}
