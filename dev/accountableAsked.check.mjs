// Headless check: a task filed from someone's chat message names them as Accountable by default.
//   python3 scripts/check-ui.py -- node dev/accountableAsked.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?asked&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  const card = page.locator('.board-view [data-bead="yoke-7k2.6"]');
  await card.waitFor();
  await card.click();
  const chip = page.locator('.drawer .accountable-label .task-people-picker .arci-chip');
  await chip.waitFor();
  // The pill shows the name; where the default came from is its tooltip.
  const accountable = await chip.getAttribute('data-label');
  console.log({ accountable });
  assert.match(accountable, /\(asked in chat\)$/);
  await page.locator('.drawer').screenshot({ path: `${out}/accountable-asked.png` });
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
