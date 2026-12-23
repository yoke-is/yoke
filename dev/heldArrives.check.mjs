// Someone asks to add an agent while the host's window is open and its chat is slow to read: the
// host is told, the Inbox lists it first, once, and Approve clears it.
// Run with scripts/check-ui.py (SHOT_DIR for the shot).
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.env.SHOT_DIR ?? '.';
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2 });
  await page.goto(`${process.env.YOKE_MOCK_URL}?members=3&hands&relay=up&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('.member-avatar').first().waitFor();

  // In front, on the chat: a notice in the window.
  await page.evaluate(() => { window.__slowHistory = 60_000; document.hasFocus = () => true; window.__askToAdd('builder-andi'); });
  const toast = page.locator('.toast', { hasText: 'builder-andi' });
  await toast.waitFor({ timeout: 5000 });
  console.log('notice:', await toast.innerText());

  // In the background: a banner, and its click opens the Inbox.
  await page.evaluate(() => { document.hasFocus = () => false; window.__askToAdd('scout'); });
  await page.waitForFunction(() => window.__banners?.some((b) => b.inbox), null, { timeout: 5000 });
  const banners = await page.evaluate(() => window.__banners.filter((b) => b.inbox));
  console.log('banners:', JSON.stringify(banners));
  assert.equal(banners.length, 1);
  await page.evaluate(() => window.__clickBanner(window.__banners.findIndex((b) => b.inbox)));

  const requests = page.locator("section[aria-label='Requests to your agents']");
  await requests.waitFor();
  assert.equal(await page.locator('.inbox-section').first().getAttribute('aria-label'), 'Requests to your agents');
  // Wren's message waits in the mock from the start; these are Sam's two asks.
  const rows = requests.locator('.inbox-request', { hasText: 'a new agent' });
  console.log('rows:', JSON.stringify(await rows.allInnerTexts()));
  assert.equal(await rows.count(), 2);
  await page.screenshot({ path: `${out}/held-arrives.png` });
  await rows.filter({ hasText: 'builder-andi' }).getByRole('button', { name: 'Approve' }).click();
  await rows.filter({ hasText: 'builder-andi' }).waitFor({ state: 'detached' });
  assert.equal(await rows.count(), 1);
  console.log('ok');
} finally {
  await browser.close();
}
