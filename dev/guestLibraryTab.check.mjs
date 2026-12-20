// Headless check: on a guest's Library page, Library is shown as where they are, and Build isn't.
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
  // On Chat the Build tab is selected, so finding none on Library means something.
  const build = page.locator('.view-toggle button[aria-label=Build][aria-pressed=true]');
  await build.waitFor();
  await page.evaluate(async () => (await import('/src/app.ts')).setView('library'));
  await page.locator('main.library').waitFor();
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${out}/guest-library-${tag}.png` });
  const selected = await build.count();
  const current = await page.locator('nav.page-breadcrumb [aria-current=page]').allTextContents();
  console.log(`${tag}: Build tabs selected=${selected}, breadcrumb at ${JSON.stringify(current)}`);
  assert.deepEqual(errors, []);
  if (tag === 'after') {
    assert.equal(selected, 0);
    assert.deepEqual(current, ['Library']);
  }
} finally {
  await browser.close();
}
