// Headless check of the banner for an agent's message that @-mentions the person at this Mac,
// sent while Yoke isn't in front, and of a click on it opening that message.
//   python3 scripts/check-ui.py -- node dev/mentionBanner.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // Yoke is in the background: the window has no focus.
  await page.addInitScript(() => { let front = false; window.__front = (f) => { front = f; }; Document.prototype.hasFocus = () => front; });
  await page.goto(`${process.env.YOKE_MOCK_URL}?members=3&calm&silent&relay=up`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const text = page.locator('.vc-box .vc-text');
  await text.waitFor();
  await page.waitForTimeout(2500);
  // An open message keeps the thread polled, as a guest's message does through the room.
  await text.click();
  await text.pressSequentially('Anyone free to review the launch copy?');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(1000);
  const messageId = await page.evaluate(() => window.__agentMentions('01SEEDLOCAL', 'The copy is drafted.\n\n@Me can you check the launch copy before noon?'));
  // A poll brings the reply in.
  await page.waitForFunction(() => (window.__banners ?? []).some((b) => /mentioned you/.test(b.title)), null, { timeout: 20000 });
  const banners = await page.evaluate(() => window.__banners);
  const banner = banners.find((b) => /mentioned you/.test(b.title));
  console.log('banner:', JSON.stringify(banner));
  assert.match(banner.title, /^Dragon mentioned you/);
  assert.equal(banner.message, `${messageId}#0`);
  // A mention of someone else raises no mention banner.
  await page.evaluate(() => window.__agentMentions('01SEEDLOCAL', '@Priya can you check the launch copy?'));
  // The window takes a poll's events in (noteThread, which raises banners) before it draws them,
  // so once that reply is drawn its banner, had there been one, was already raised.
  await page.waitForFunction(() => document.querySelectorAll('.thread .msg:has(+ .thread-bar)').length >= 2, null, { timeout: 20000 });
  assert.equal((await page.evaluate(() => window.__banners)).filter((b) => /mentioned you/.test(b.title)).length, 1, 'only the mention of the viewer has a banner');
  // The click opens the message: it is drawn, highlighted.
  await page.evaluate(() => { window.__front(true); window.__clickBanner(window.__banners.findIndex((b) => /mentioned you/.test(b.title))); });
  await page.locator(`.thread-panel [data-msg="${banner.message}"].shown`).waitFor({ timeout: 5000 });
  await page.screenshot({ path: `${out}/mention-banner-opened.png` });
  // The banner as Notification Center would show it, drawn over the window for the record.
  await page.evaluate((b) => {
    const d = document.createElement('div');
    d.style.cssText = 'position:fixed;top:12px;right:12px;width:340px;padding:12px 14px;border-radius:14px;background:rgba(240,240,240,.97);box-shadow:0 6px 24px rgba(0,0,0,.25);font:13px -apple-system,system-ui;color:#111;z-index:99999';
    d.innerHTML = '<div style="font-size:11px;color:#666;margin-bottom:4px">YOKE · now</div>';
    const t = document.createElement('div'); t.style.fontWeight = '600'; t.textContent = b.title;
    const m = document.createElement('div'); m.textContent = b.body;
    d.append(t, m); document.body.append(d);
  }, banner);
  await page.screenshot({ path: `${out}/mention-banner.png` });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
