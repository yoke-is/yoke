// Headless check of an image's feedback toolbar in the mock: clicks that open the
// picture, hover, react, take back, keyboard, sketch, choose an option.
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
  if (process.env.SHOT_TAG) {
    await media.locator('img').hover();
    await page.screenshot({ path: `${out}/${process.env.SHOT_TAG}-hover.png` });
  }
  // Pressed anywhere, its corners included, the picture opens and nothing is sent.
  const sentBefore = await panel.locator('.msg.me').count();
  const box = await media.locator('img').boundingBox();
  for (const [x, y] of [[0.5, 0.5], [0.08, 0.08], [0.92, 0.08], [0.72, 0.08], [0.6, 0.08], [0.92, 0.92], [0.08, 0.92]]) {
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.click(box.x + box.width * x, box.y + box.height * y);
    await page.locator('.image-dialog').waitFor({ timeout: 2000 }).catch(() => { throw new Error(`a click at ${x}, ${y} of the picture didn't open it`); });
    await page.keyboard.press('Escape');
    await page.locator('.image-dialog').waitFor({ state: 'detached' });
  }
  assert.equal(await panel.locator('.msg.me').count(), sentBefore, 'opening the picture sends nothing');
  assert.equal(await media.locator('.image-reactions').count(), 0);
  await page.mouse.move(5, 5);
  await page.locator('body').evaluate(() => document.activeElement?.blur());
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

  // Taken back by keyboard once the agent has answered it: gone from the picture, and the agent is told.
  await panel.locator('.msg.me').last().scrollIntoViewIfNeeded();
  await page.waitForFunction(() => { const me = [...document.querySelectorAll('.thread-panel .msg.me')].at(-1); let n = me?.nextElementSibling; while (n && !n.hasAttribute('data-msg')) n = n.nextElementSibling; return !!n; }, null, { timeout: 30000 });
  await fresh.getByRole('button', { name: 'Thumbs up' }).focus();
  const reacted = await fresh.locator('.image-feedback').ariaSnapshot();
  console.log('reacted toolbar:', reacted.replace(/\n\s*/g, ' | '));
  assert.match(reacted, /button "Thumbs up" \[pressed\]/);
  await page.keyboard.press('Enter');
  await fresh.locator('.image-reactions').waitFor({ state: 'detached', timeout: 5000 });
  assert.equal(await fresh.getByRole('button', { name: 'Thumbs up' }).getAttribute('aria-pressed'), 'false');
  const told = panel.locator('.msg.me', { hasText: 'Took back my 👍' });
  await told.waitFor({ timeout: 5000 });
  assert.equal(await panel.locator('.msg.me .taken-back').count(), 1, 'the reaction says it was taken back');
  await told.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/2b-taken-back.png` });

  // Keyboard: focus reaches the toolbar and shows it without a pointer.
  await fresh.getByRole('button', { name: 'Thumbs down' }).focus();
  await page.keyboard.press('Shift+Tab');
  const focused = await page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
  assert.equal(focused, 'Thumbs up');
  assert.equal(await fresh.locator('[role="toolbar"]').evaluate((el) => getComputedStyle(el).opacity), '1', 'toolbar shown on focus');
  await page.screenshot({ path: `${out}/3-keyboard-focus.png` });

  for (const name of ['Thumbs down', 'Copy picture', 'Download picture', 'Sketch']) {
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), name);
  }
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
  const replies = await openReplies(page, 'Option A');
  const b = replies.locator('.message-media', { has: page.locator('img[alt="Option B"]') }).first();
  // It came in a progress update, which stays in view once the answer is in, since it holds an option.
  await b.waitFor();
  assert.equal(await replies.locator('.chat-fold', { has: page.locator('img[alt="Option B"]') }).count(), 0, 'an option never folds away');
  await b.scrollIntoViewIfNeeded();
  const bBar = b.locator('[role="toolbar"]');
  console.log('option B toolbar:', (await bBar.ariaSnapshot()).replace(/\n\s*/g, ' | '));
  assert.match(await bBar.ariaSnapshot(), /- button "Choose option B"\n\s*- button "Thumbs up"/);
  await b.getByRole('button', { name: 'Thumbs up' }).focus();
  await page.keyboard.press('Shift+Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Choose option B');
  await page.screenshot({ path: `${out}/6-choose-focus.png` });
  await page.keyboard.press('Enter');
  const choice = replies.locator('.msg.me', { hasText: 'Option B' }).last();
  await choice.waitFor({ timeout: 5000 });
  const choiceText = (await choice.textContent())?.replace(/\s+/g, ' ').trim();
  console.log('choice sent:', choiceText);
  // Its quote is the chosen picture itself, under its own caption.
  assert.equal(await choice.locator('.reply-quote-media img[alt="Option B"]').count(), 1, 'the choice quotes the option it names');
  assert.equal(await choice.locator('.reply-quote-media img[alt="Option A"]').count(), 0);
  const chosen = replies.locator('.message-media', { has: page.locator('img[alt="Option B"]') }).first();
  await page.waitForFunction(() => document.querySelector('.thread-panel .message-media img[alt="Option B"]')?.closest('.message-media')?.querySelector('[aria-label="Choose option B"]')?.getAttribute('aria-pressed') === 'true', null, { timeout: 5000 });
  const optionA = () => replies.locator('.message-media', { has: page.locator('img[alt="Option A"]') }).first().getByRole('button', { name: 'Choose option A' });
  assert.equal(await optionA().getAttribute('aria-pressed'), 'false');
  await chosen.getByRole('button', { name: 'Choose option B' }).focus();
  await chosen.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/7-choice-pressed.png` });
  await choice.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/8-choice-sent.png` });

  // Changing one's mind: A, in another reply of the same answer, takes the choice from B, and B can be chosen again.
  await optionA().focus();
  await page.keyboard.press('Enter');
  const pressed = (alt) => page.evaluate((a) => document.querySelector(`.thread-panel .message-media img[alt="${a}"]`)?.closest('.message-media')?.querySelector(`[aria-label="Choose option ${a.slice(-1)}"]`)?.getAttribute('aria-pressed'), alt);
  await page.waitForFunction(() => document.querySelector('.thread-panel .message-media img[alt="Option A"]')?.closest('.message-media')?.querySelector('[aria-label="Choose option A"]')?.getAttribute('aria-pressed') === 'true', null, { timeout: 5000 });
  assert.equal(await pressed('Option B'), 'false', 'choosing A unpresses B');
  await replies.locator('.message-media', { has: page.locator('img[alt="Option B"]') }).first().getByRole('button', { name: 'Choose option B' }).focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('.thread-panel .message-media img[alt="Option B"]')?.closest('.message-media')?.querySelector('[aria-label="Choose option B"]')?.getAttribute('aria-pressed') === 'true', null, { timeout: 5000 });
  assert.equal(await pressed('Option A'), 'false', 'choosing B again unpresses A');
  const quoted = await replies.locator('.msg.me .reply-quote-media img').evaluateAll((imgs) => imgs.map((i) => i.alt));
  console.log('quoted by the sent replies:', quoted.join(', '));
  assert.deepEqual(quoted.slice(-3), ['Option B', 'Option A', 'Option B'], 'each choice quotes the picture chosen');
  // The pressed Choose keeps its dark tick on amber in both themes.
  for (const theme of ['dark', 'light']) {
    await page.emulateMedia({ colorScheme: theme });
    await page.waitForFunction((t) => document.documentElement.dataset.theme === t, theme);
    await chosen.getByRole('button', { name: 'Choose option B' }).focus();
    await chosen.scrollIntoViewIfNeeded();
    await page.mouse.move(5, 5);
    await page.waitForTimeout(700); // a message's background fades to its new colour
    await page.screenshot({ path: `${out}/9-choice-pressed-${theme}.png` });
    const { color, backgroundColor } = await chosen.getByRole('button', { name: 'Choose option B' }).evaluate((el) => { const { color, backgroundColor } = getComputedStyle(el); return { color, backgroundColor }; });
    assert.deepEqual({ color, backgroundColor }, { color: 'rgb(21, 20, 15)', backgroundColor: 'rgb(255, 178, 0)' }, theme);
  }
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
