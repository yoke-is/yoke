// Headless check of Open and Download in the mock's Library: Open only on a file the Mac opens,
// the name of any other downloads it, and a download says where it went.
//   python3 scripts/check-ui.py -- node dev/libraryOpens.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?library=demo`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('nav.side').getByRole('button', { name: 'Library', exact: true }).click();
  await page.locator('main.library .lib-item').first().waitFor();
  await page.getByRole('button', { name: 'Normal', exact: true }).click();
  await page.locator('main.library input[type=file]').setInputFiles({ name: 'landing.html', mimeType: 'text/html', buffer: Buffer.from('<h1>Landing</h1>') });
  const html = page.locator('.lib-item', { hasText: 'landing.html' });
  await html.waitFor();
  await page.screenshot({ path: `${out}/library-opens-${tag}.png` });
  if (tag !== 'before') {
    assert.equal(await page.getByRole('button', { name: 'Open landing.html', exact: true }).count(), 0, 'no Open on a file that can only be downloaded');
    assert.equal(await page.getByRole('button', { name: 'Open Onboarding screen.png', exact: true }).count(), 1, 'Open on a picture');
    await html.locator('.lib-name').click();
    await page.getByRole('status').filter({ hasText: 'Saved to Downloads as landing.html.' }).waitFor();
    assert.equal(await page.getByRole('alert').count(), 0, 'the name downloads instead of failing to open');
    await page.screenshot({ path: `${out}/library-download-${tag}.png` });
  }
  assert.deepEqual(errors, []);
  console.log(`library opens check ok (${tag})`);
} finally {
  await browser.close();
}
