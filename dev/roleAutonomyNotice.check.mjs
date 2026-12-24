// Headless check: after an update, a host with invited people is told once how far agents go
// for them, once What's new is closed; the card opens Settings → Autonomy and doesn't come back.
//   python3 scripts/check-ui.py -- node dev/roleAutonomyNotice.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const url = new URL(process.env.YOKE_MOCK_URL);
  await page.goto(url.href);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(() => {
    localStorage.setItem('yoke-mock-risk-levels', JSON.stringify({ ask_before_merging_at: 'very-high', autonomy: 'yolo', low: 'a', medium: 'b', high: 'c', very_high: 'd' }));
    for (const key of ['yoke.role-autonomy.shown', 'yoke-mock-seen']) localStorage.removeItem(key);
  });
  url.searchParams.set('updated', '1');
  await page.goto(url.href);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const card = page.getByRole('region', { name: 'What agents do for people you invited' });
  await page.locator('.whats-new').getByRole('button', { name: /close/i }).first().click();
  await card.waitFor();
  const text = await card.innerText();
  assert.match(text, /Team leads' and Collaborators' wait for your Approve/);
  await page.screenshot({ path: `${out}/role-autonomy-notice.png` });
  await card.getByRole('button', { name: 'Open Autonomy settings' }).click();
  await page.locator('section.autonomy').waitFor();
  assert.equal(await card.count(), 0);
  await page.evaluate(() => localStorage.removeItem('yoke-mock-seen'));
  await page.goto(url.href);
  await page.locator('.whats-new').getByRole('button', { name: /close/i }).first().click();
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  assert.equal(await card.count(), 0, 'told once');
  assert.deepEqual(errors, []);
  console.log(text);
} finally {
  await browser.close();
}
