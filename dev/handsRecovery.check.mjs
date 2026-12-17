// Headless check: when saving that the Hands list was shown today fails, the list says so,
// stays closed once closed, and saves again after a minute.
//   python3 scripts/check-ui.py -- node dev/handsRecovery.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.clock.install();
  await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&hands=1&handsfail&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  const list = page.getByRole('dialog', { name: 'Your Hands list', exact: true });
  await list.waitFor();
  await list.getByText("The daily reminder couldn't be saved.").waitFor();
  await page.screenshot({ path: `${out}/hands-seen-failed.png` });
  await list.getByRole('button', { name: 'Close' }).first().click();
  await page.clock.runFor(5_000);
  assert.equal(await list.count(), 0, 'a failed save must not reopen the closed list');
  await page.clock.runFor(61_000);
  await page.getByRole('button', { name: /^Hands \d/ }).click();
  await list.waitFor();
  await page.clock.runFor(1_000);
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('yoke-mock-hands') ?? '{}').last_shown);
  await page.screenshot({ path: `${out}/hands-seen-recovered.png` });
  assert.ok(saved, `the retry saved the day shown: ${saved}`);
  assert.deepEqual(errors, []);
  console.log({ failed: 'shown', reopened: false, retried: saved });
} finally { await browser.close(); }
