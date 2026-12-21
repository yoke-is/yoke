// Headless check: a guest the host puts on a task's Consult list, and an epic's Inform list, is told
// so on a card that stays until they act, and its Chat button opens the task's chat.
//   python3 scripts/check-ui.py -- node dev/guestAsked.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const errors = [];
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?relay=up&update=none&mode=guest`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
  // Their Yoke has looked once, before the host put them on any list.
  await page.evaluate(() => window.__hostAdded(0));
  await page.waitForFunction(() => Object.keys(localStorage).some((k) => k.startsWith('yoke.told.')));
  await page.evaluate(() => window.__hostAdded(1));
  const card = page.locator('.task-asks');
  await card.waitFor({ timeout: 10_000 });
  const rows = () => card.locator('.task-ask-text').allTextContents();
  assert.deepEqual(await rows(), ['Ana Lee is consulting you about task-7k2.6 Scale the countdown with transcript confidence']);
  await card.screenshot({ path: `${out}/asked-consult.png` });
  await page.screenshot({ path: `${out}/asked-consult-window.png` });
  await page.evaluate(() => window.__hostAdded(2));
  await card.locator('.task-ask').nth(1).waitFor({ timeout: 10_000 });
  assert.deepEqual(await rows(), [
    'Ana Lee is keeping you informed about epic-7k2 Voice composer',
    'Ana Lee is consulting you about task-7k2.6 Scale the countdown with transcript confidence',
  ]);
  await card.screenshot({ path: `${out}/asked-inform.png` });
  // Sent again with the next frame, it isn't told again.
  await page.evaluate(() => window.__hostAdded(2));
  await page.waitForTimeout(2_000);
  assert.equal(await card.locator('.task-ask').count(), 2);
  await page.getByRole('button', { name: 'Chat about task-7k2.6 Scale the countdown with transcript confidence' }).click();
  const box = page.locator('.drawer .card-discussion textarea');
  await box.waitFor({ timeout: 15_000 });
  await page.waitForFunction(() => document.activeElement?.matches('.drawer .card-discussion textarea'), null, { timeout: 10_000 });
  assert.match(await page.locator('.drawer').innerText(), /Scale the countdown with transcript confidence/);
  assert.deepEqual(await rows(), ['Ana Lee is keeping you informed about epic-7k2 Voice composer']);
  await page.screenshot({ path: `${out}/asked-chat-opened.png` });
  assert.deepEqual(errors, []);
  console.log('guest asked: OK');
} finally {
  await browser.close();
}
