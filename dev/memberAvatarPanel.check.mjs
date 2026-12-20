// Headless check: pressing a member's circle in the project header opens their person panel, and
// pressing it again closes it.
//   python3 scripts/check-ui.py -- node dev/memberAvatarPanel.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?members=3&relay=up&photos&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  const circle = page.locator('.app-bar .member-avatars .member-avatar').nth(1);
  await circle.waitFor();
  const name = await circle.getAttribute('aria-label');
  await circle.click();
  const panel = page.locator('.person-panel');
  await panel.waitFor({ timeout: 5000 });
  const title = await panel.locator('.side-panel-head h3').textContent();
  console.log({ name, title, pressed: await circle.getAttribute('aria-pressed') });
  assert.equal(title, name);
  assert.equal(await circle.getAttribute('aria-pressed'), 'true');
  await page.screenshot({ path: `${out}/member-avatar-panel-${tag}.png` });
  await circle.click();
  await panel.waitFor({ state: 'detached', timeout: 5000 });
  assert.equal(await circle.getAttribute('aria-pressed'), 'false');
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
