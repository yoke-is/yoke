// Headless check of Delete in a message's ⋯ menu: offered last of Yoke's own actions while no agent has
// replied, and pressing it removes the message from the thread.
//   python3 scripts/check-ui.py -- node dev/deleteMessage.check.mjs OUT_DIR
// Run by hand, like the other dev/*.check.mjs; it is not part of npm test.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
  const text = 'Rename the onboarding screen to Welcome.';
  const box = page.locator('.composer-wrap .vc-text');
  await box.fill(text);
  await box.press('Enter');
  const msg = page.locator('main.chat .msg.me', { hasText: text }).last();
  await msg.waitFor();
  // A later message keeps the menu clear of the composer.
  await box.fill('And the settings screen to Preferences.');
  await box.press('Enter');
  await page.locator('main.chat .msg.me', { hasText: 'Preferences' }).waitFor();
  await msg.scrollIntoViewIfNeeded();
  await msg.hover();
  await msg.locator('.msg-menu > summary').last().click();
  const items = msg.locator('.msg-menu[open] .items');
  // The menu fills in just after it opens, all at once: its label says it has.
  await items.locator('.draft-label').waitFor();
  const labels = await items.locator('button.item:visible').allTextContents();
  assert.deepEqual(labels.slice(0, 3), ['Add to Library', 'Make a task', 'Delete'], labels.join(' | '));
  const b = await items.boundingBox();
  await page.screenshot({ path: `${out}/delete-menu.png`, clip: { x: Math.max(0, b.x - 260), y: Math.max(0, b.y - 80), width: Math.min(720, 1280 - Math.max(0, b.x - 260)), height: b.height + 120 } });
  await items.locator('button.delete-message').click();
  await page.locator('main.chat .msg.me', { hasText: text }).waitFor({ state: 'detached' });
  await page.screenshot({ path: `${out}/after-delete.png` });
  // With replies on, the mock's agent sends a progress note after 2 s: Delete is no longer shown.
  await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
  const asked = 'Check the release notes.';
  await box.fill(asked);
  await box.press('Enter');
  const answered = page.locator('main.chat .msg.me', { hasText: asked }).last();
  await answered.waitFor();
  await page.locator('main.chat .thread .msg.me:has-text("Check the release notes.") + .thread-bar').waitFor({ timeout: 15000 });
  await answered.hover();
  // A reply redraws the message a few times, and each closes its menu: open it until one stays open
  // and filled in, and read Delete from it at that moment.
  let offered = null;
  for (const until = Date.now() + 15000; offered === null && Date.now() < until; await page.waitForTimeout(50)) {
    if (!(await answered.locator('.msg-menu[open]').count())) await answered.locator('.msg-menu > summary').last().click();
    offered = await answered.evaluate((el) => {
      const items = el.querySelector('.msg-menu[open] .items');
      return items?.querySelector('.draft-label') ? !!items.querySelector('button.delete-message')?.checkVisibility() : null;
    });
  }
  assert.equal(offered, false, offered ? 'Delete is hidden once an agent replied' : 'the menu opened');
  assert.deepEqual(errors, []);
  console.log('ok: Delete sits below Make a task, removes the message, and is gone once an agent replied');
} finally {
  await browser.close();
}
