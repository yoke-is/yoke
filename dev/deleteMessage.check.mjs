// Headless check of Delete in a message's ⋯ menu: offered below Add to Library, it asks once and says
// what stays. A message no agent answered goes; an answered one leaves "Message deleted" above its answers.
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
  await items.locator('button.delete-message').waitFor();
  const labels = await items.locator('button.item:visible').allTextContents();
  assert.deepEqual(labels.slice(0, 2), ['Add to Library', 'Delete'], labels.join(' | '));
  const b = await items.boundingBox();
  await page.screenshot({ path: `${out}/delete-menu.png`, clip: { x: Math.max(0, b.x - 260), y: Math.max(0, b.y - 80), width: Math.min(720, 1280 - Math.max(0, b.x - 260)), height: b.height + 120 } });
  await items.locator('button.delete-message').click();
  const ask = page.locator('dialog.confirm-dialog');
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await ask.waitFor({ state: 'detached' });
  assert.equal(await msg.count(), 1, 'Cancel leaves the message');
  await msg.hover();
  await msg.locator('.msg-menu > summary').last().click();
  await items.locator('button.delete-message').click();
  assert.equal(await ask.locator('p').textContent(), "It goes from this project for everyone, as each person's Yoke hears of it. An agent still on it is told to drop it, but keeps what it was sent. This can't be undone.");
  await page.screenshot({ path: `${out}/delete-ask.png` });
  await ask.getByRole('button', { name: 'Delete message' }).click();
  await page.locator('main.chat .msg.me', { hasText: text }).waitFor({ state: 'detached' });
  await page.screenshot({ path: `${out}/after-delete.png` });
  // With replies on, the mock's agent sends a progress note after 2 s: the message keeps its place.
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
  // and filled in, and press Delete in it at that moment.
  let pressed = false;
  for (const until = Date.now() + 15000; !pressed && Date.now() < until; await page.waitForTimeout(50)) {
    if (!(await answered.locator('.msg-menu[open]').count())) await answered.locator('.msg-menu > summary').last().click();
    pressed = await answered.evaluate((el) => {
      const items = el.querySelector('.msg-menu[open] .items');
      const button = items?.querySelector('.draft-label') && items.querySelector('button.delete-message');
      if (!button?.checkVisibility()) return false;
      button.click();
      return true;
    });
  }
  assert.ok(pressed, 'Delete is offered on a message an agent answered');
  assert.match(await ask.locator('p').textContent(), /^Its words go from this project for everyone.*“Message deleted” and the answers stay\./);
  await page.screenshot({ path: `${out}/delete-ask-answered.png` });
  await ask.getByRole('button', { name: 'Delete message' }).click();
  await page.locator('main.chat .msg.me .message-deleted').waitFor();
  assert.equal(await page.locator('main.chat .msg.me', { hasText: asked }).count(), 0, 'its words are gone');
  assert.ok(await page.locator('main.chat .msg.me:has(.message-deleted) ~ .thread-bar').count(), 'its answers stay in its thread');
  const blank = page.locator('main.chat .msg.me:has(.message-deleted)').last();
  await blank.hover();
  assert.equal(await blank.locator('.who-tools:visible').count(), 0, 'with no actions left, pointing at it shows no box for them');
  await page.screenshot({ path: `${out}/after-delete-answered.png` });
  assert.deepEqual(errors, []);
  console.log('ok: Delete asks once, takes an unanswered message away, and leaves "Message deleted" above the answers of an answered one');
} finally {
  await browser.close();
}
