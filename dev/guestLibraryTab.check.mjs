// Headless check: on a guest's Library page, the Build tab isn't shown as selected.
//   python3 scripts/check-ui.py -- node dev/guestLibraryTab.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 760 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?mode=guest&relay=up`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.evaluate(async () => (await import('/src/app.ts')).setView('library'));
  await page.locator('main.library').waitFor();
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${out}/guest-library-${tag}.png` });
  const pressed = await page.locator('.view-toggle button[aria-label=Build]').getAttribute('aria-pressed');
  console.log(`${tag}: Build aria-pressed=${pressed}`);
  assert.deepEqual(errors, []);
  if (tag === 'after') assert.equal(pressed, 'false');
} finally {
  await browser.close();
}
