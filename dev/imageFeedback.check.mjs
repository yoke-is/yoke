// Headless check of an image's feedback toolbar in the mock: hover, react, keyboard, annotate.
//   python3 scripts/check-ui.py -- node dev/imageFeedback.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { openReplies } from './threadFixture.mjs';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?media`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const panel = await openReplies(page, 'Option A');
  const media = panel.locator('.message-media', { has: page.locator('img[alt="Option A"]') }).first();
  await media.waitFor();
  await media.scrollIntoViewIfNeeded();
  const bar = media.locator('[role="toolbar"]');
  assert.equal(await bar.evaluate((el) => getComputedStyle(el).opacity), '0', 'toolbar hidden at rest');
  await media.locator('img').hover();
  await page.waitForTimeout(150);
  assert.equal(await bar.evaluate((el) => getComputedStyle(el).opacity), '1', 'toolbar shown on hover');
  await page.screenshot({ path: `${out}/1-hover-toolbar.png` });

  // By keyboard: the button pressed keeps the focus once the chat has drawn the reaction.
  await bar.getByRole('button', { name: 'Thumbs up' }).focus();
  await page.keyboard.press('Enter');
  const fresh = panel.locator('.message-media', { has: page.locator('img[alt="Option A"]') }).first();
  await fresh.locator('.image-reactions').waitFor({ timeout: 5000 });
  assert.equal(await fresh.locator('.image-reactions').getAttribute('aria-label'), '1 thumbs up');
  assert.equal(await fresh.getByRole('button', { name: 'Thumbs up' }).getAttribute('aria-pressed'), 'true');
  assert.equal(await fresh.getByRole('button', { name: 'Thumbs up' }).evaluate((b) => b === document.activeElement), true, 'focus stays on the pressed button');
  await page.mouse.move(5, 5);
  await fresh.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/2-reaction-shown.png` });
  const reaction = panel.locator('.msg.me').last();
  const sent = await reaction.textContent();
  console.log('last sent message:', sent?.replace(/\s+/g, ' ').trim());
  // A reaction is feedback: no "Waiting for", "No answer" or "Not filed yet" follows it.
  const after = await reaction.evaluate((el) => { const out = []; for (let n = el.nextElementSibling; n && !n.hasAttribute('data-msg'); n = n.nextElementSibling) out.push(n.textContent); return out.join(' | '); });
  assert.equal(after, '', `nothing waits on a reaction, got: ${after}`);
  await reaction.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/5-reaction-no-waiting.png` });

  // Keyboard: focus reaches the toolbar and shows it without a pointer.
  await fresh.getByRole('button', { name: 'Thumbs down' }).focus();
  await page.keyboard.press('Shift+Tab');
  const focused = await page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
  assert.equal(focused, 'Thumbs up');
  assert.equal(await fresh.locator('[role="toolbar"]').evaluate((el) => getComputedStyle(el).opacity), '1', 'toolbar shown on focus');
  await page.screenshot({ path: `${out}/3-keyboard-focus.png` });

  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Annotate');
  await page.keyboard.press('Enter');
  await page.locator('.inline-sketch').waitFor({ timeout: 15000 });
  await page.locator('.inline-sketch .excalidraw').waitFor({ timeout: 20000 });
  await page.waitForTimeout(1500);
  assert.ok(await page.locator('.reply-quote').count(), 'reply quotes the image');
  console.log('reply quote:', (await page.locator('.reply-quote').first().textContent())?.replace(/\s+/g, ' ').trim());
  await page.locator('.inline-sketch').scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/4-annotate-canvas.png` });
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
