// Headless check of Settings → Disk space in the mock: what each Mac's last cleanup did, and why
// it is off when it is.
//   python3 scripts/check-ui.py -- node dev/buildCleanup.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { openSettings } from './settings.mjs';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(process.env.YOKE_MOCK_URL);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await openSettings(page);
  const section = page.locator('section.build-cleanup');
  await section.locator('.cleanup-runs li').nth(2).waitFor();
  assert.equal(await section.locator('[role=status]').textContent(), 'On, once a day.');
  assert.deepEqual(await section.locator('.cleanup-runs li').allTextContents(), [
    'Yoke on this Mac, 3 h ago: cleared 4 folders. Free disk went from 15.2 GB to 23.1 GB.',
    'Yoke on studio.local, 5 h ago: nothing to clear.',
    "Garden on offline.local, 1 h ago: couldn't check everything. Yoke tries again later.",
  ]);
  await section.scrollIntoViewIfNeeded();
  await section.screenshot({ path: `${out}/build-cleanup.png` });
  const autonomy = page.locator('section.autonomy');
  await autonomy.scrollIntoViewIfNeeded();
  await autonomy.locator('summary', { hasText: 'What each level means' }).click();
  await autonomy.screenshot({ path: `${out}/build-cleanup-autonomy.png` });
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
