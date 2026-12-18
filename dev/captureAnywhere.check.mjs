// Headless check of a screenshot from any app (⌘⇧2) landing in the mock's message box.
//   python3 scripts/check-ui.py -- node dev/captureAnywhere.check.mjs OUT_DIR
// YOKE_MOCK_URL may carry ?noscreen (no Screen Recording yet).
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const url = new URL(process.env.YOKE_MOCK_URL);
  url.searchParams.set('noscreen', '');
  await page.goto(url.href);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.locator('.composer-wrap .vc-text').waitFor();
  const anywhere = () => page.evaluate(() => window.__captureAnywhere());

  // Not granted: one line and a button to System Settings, and nothing attached.
  await anywhere();
  const card = page.locator('.attach-note.permission');
  await card.waitFor();
  assert.equal(await card.locator('p').textContent(), 'Turn on Screen Recording for Yoke, then reopen Yoke.');
  assert.deepEqual(await card.locator('button').evaluateAll((bs) => bs.map((b) => b.getAttribute('aria-label') ?? b.textContent)), ['Open System Settings', 'Not now']);
  assert.equal(await page.locator('.attach-thumb').count(), 0);
  await page.locator('.composer-wrap').screenshot({ path: `${out}/1-not-granted.png` });

  // Granted (the mock's person said yes and reopened): the shot lands in the box.
  await anywhere();
  await page.locator('.attach-thumb').waitFor();
  assert.equal(await card.count(), 0);
  await page.locator('.composer-wrap').screenshot({ path: `${out}/2-captured.png` });
  await page.screenshot({ path: `${out}/3-captured-window.png` });

  // Stopped: refused, with the reason in the box.
  await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('stop_all', { by: 'button' }));
  await anywhere();
  await page.locator('.attach-note.error').waitFor();
  assert.equal(await page.locator('.attach-note.error').textContent(), 'Everything is stopped. Resume to take a screenshot.');
  assert.equal(await page.locator('.attach-thumb').count(), 1);
  await page.locator('.composer-wrap').screenshot({ path: `${out}/4-stopped.png` });
  assert.deepEqual(errors, []);
  console.log('capture-anywhere check passed');
} finally {
  await browser.close();
}
