// Headless check of an image's feedback toolbar in the mock: hover, react, keyboard, annotate, choose an option.
//   python3 scripts/check-ui.py -- node dev/imageFeedback.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?media`);
  const media = page.locator('.message-media', { has: page.locator('img[alt="Option A"]') }).first();
  await media.waitFor();
  await media.scrollIntoViewIfNeeded();
  const bar = media.locator('[role="toolbar"]');
  assert.equal(await bar.evaluate((el) => getComputedStyle(el).opacity), '0', 'toolbar hidden at rest');
  await media.locator('img').hover();
  await page.waitForTimeout(150);
  assert.equal(await bar.evaluate((el) => getComputedStyle(el).opacity), '1', 'toolbar shown on hover');
  await page.screenshot({ path: `${out}/1-hover-toolbar.png` });

  await bar.getByRole('button', { name: 'Thumbs up' }).click();
  const fresh = page.locator('.message-media', { has: page.locator('img[alt="Option A"]') }).first();
  await fresh.locator('.image-reactions').waitFor({ timeout: 5000 });
  assert.equal(await fresh.locator('.image-reactions').getAttribute('aria-label'), '1 thumbs up');
  assert.equal(await fresh.getByRole('button', { name: 'Thumbs up' }).getAttribute('aria-pressed'), 'true');
  await page.mouse.move(5, 5);
  await fresh.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/2-reaction-shown.png` });
  const reaction = page.locator('.msg.me').last();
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

  // Choosing an option by keyboard, on a fresh page so the sketch above covers nothing: Choose
  // comes first on an image captioned "Option B".
  await page.goto(`${process.env.YOKE_MOCK_URL}?media`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const b = page.locator('.message-media', { has: page.locator('img[alt="Option B"]') }).first();
  // It came in a progress update, which folds into one line once the answer is in.
  await page.locator('.chat-fold', { has: page.locator('img[alt="Option B"]') }).locator('.chat-fold-line').click();
  await b.scrollIntoViewIfNeeded();
  const bBar = b.locator('[role="toolbar"]');
  console.log('option B toolbar:', (await bBar.ariaSnapshot()).replace(/\n\s*/g, ' | '));
  assert.match(await bBar.ariaSnapshot(), /- button "Choose option B"\n\s*- button "Thumbs up"/);
  await b.getByRole('button', { name: 'Thumbs up' }).focus();
  await page.keyboard.press('Shift+Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Choose option B');
  await page.screenshot({ path: `${out}/6-choose-focus.png` });
  await page.keyboard.press('Enter');
  const choice = page.locator('.msg.me', { hasText: 'Option B' }).last();
  await choice.waitFor({ timeout: 5000 });
  const choiceText = (await choice.textContent())?.replace(/\s+/g, ' ').trim();
  console.log('choice sent:', choiceText);
  // Its quote is the chosen picture itself, under its own caption.
  assert.equal(await choice.locator('.reply-quote-media img[alt="Option B"]').count(), 1, 'the choice quotes the option it names');
  assert.equal(await choice.locator('.reply-quote-media img[alt="Option A"]').count(), 0);
  const chosen = page.locator('.message-media', { has: page.locator('img[alt="Option B"]') }).first();
  await page.waitForFunction(() => document.querySelector('.message-media img[alt="Option B"]')?.closest('.message-media')?.querySelector('[aria-label="Choose option B"]')?.getAttribute('aria-pressed') === 'true', null, { timeout: 5000 });
  const optionA = () => page.locator('.message-media', { has: page.locator('img[alt="Option A"]') }).first().getByRole('button', { name: 'Choose option A' });
  assert.equal(await optionA().getAttribute('aria-pressed'), 'false');
  await chosen.getByRole('button', { name: 'Choose option B' }).focus();
  await chosen.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/7-choice-pressed.png` });
  await choice.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/8-choice-sent.png` });

  // Changing one's mind: A, in another reply of the same answer, takes the choice from B, and B can be chosen again.
  await optionA().focus();
  await page.keyboard.press('Enter');
  const pressed = (alt) => page.evaluate((a) => document.querySelector(`.message-media img[alt="${a}"]`)?.closest('.message-media')?.querySelector(`[aria-label="Choose option ${a.slice(-1)}"]`)?.getAttribute('aria-pressed'), alt);
  await page.waitForFunction(() => document.querySelector('.message-media img[alt="Option A"]')?.closest('.message-media')?.querySelector('[aria-label="Choose option A"]')?.getAttribute('aria-pressed') === 'true', null, { timeout: 5000 });
  assert.equal(await pressed('Option B'), 'false', 'choosing A unpresses B');
  await page.locator('.message-media', { has: page.locator('img[alt="Option B"]') }).first().getByRole('button', { name: 'Choose option B' }).focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('.message-media img[alt="Option B"]')?.closest('.message-media')?.querySelector('[aria-label="Choose option B"]')?.getAttribute('aria-pressed') === 'true', null, { timeout: 5000 });
  assert.equal(await pressed('Option A'), 'false', 'choosing B again unpresses A');
  const quoted = await page.locator('.msg.me .reply-quote-media img').evaluateAll((imgs) => imgs.map((i) => i.alt));
  console.log('quoted by the sent replies:', quoted.join(', '));
  assert.deepEqual(quoted.slice(-3), ['Option B', 'Option A', 'Option B'], 'each choice quotes the picture chosen');
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
