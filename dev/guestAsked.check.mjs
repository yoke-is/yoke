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
  // What stays on the card doesn't cover the open task's title and buttons, beside it or, with no
  // room there, under them, wherever the task was scrolled to when the window narrowed.
  const boxes = () => page.evaluate(() => {
    const at = (s) => { const { left, top, right, bottom } = document.querySelector(s).getBoundingClientRect(); return { left, top, right, bottom }; };
    return { card: at('.task-asks'), head: at('.drawer .drawer-head'), drawer: at('.drawer'), width: innerWidth };
  });
  const apart = (a, b) => a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;
  const clear = async (what) => {
    await page.locator('.drawer .task-panel-content').evaluate((el) => { el.scrollTop = 0; });
    await page.waitForTimeout(300);
    const b = await boxes();
    assert.ok(apart(b.card, b.head), `${what}: the card covers the open task's header: ${JSON.stringify(b)}`);
    assert.ok(b.card.left >= 0 && b.card.right <= b.width, `${what}: the card is inside the window: ${JSON.stringify(b)}`);
    return b;
  };
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${out}/asked-chat-opened.png` });
  const wide = await clear('1280');
  assert.ok(apart(wide.card, wide.drawer), `1280: the card sits beside the task: ${JSON.stringify(wide)}`);
  assert.ok(wide.card.top >= wide.drawer.top, `1280: the card leaves the Chat and Board switch clear: ${JSON.stringify(wide)}`);
  // Widening the sidebar moves the Board's edge but leaves the task's own size as it was.
  const side = page.locator('.pane-handle:not(.for-panel)');
  await side.focus();
  for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(300);
  const board = await page.locator('.board-view').evaluate((el) => el.getBoundingClientRect().left);
  const pushed = await boxes();
  assert.ok(board > 240, `the sidebar widened: ${board}`);
  assert.equal(pushed.drawer.left, wide.drawer.left, 'the task kept its size and place');
  assert.ok(pushed.card.left >= board, `with the sidebar wider, the card stays off it: ${JSON.stringify({ board, ...pushed })}`);
  for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowLeft');
  await page.locator('.drawer .task-panel-content').evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await page.setViewportSize({ width: 640, height: 860 });
  await page.waitForTimeout(300);
  await clear('640');
  await page.screenshot({ path: `${out}/asked-chat-opened-narrow.png` });
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.locator('.drawer button.close').click();
  await page.locator('.drawer').waitFor({ state: 'hidden' });
  await page.waitForTimeout(300);
  assert.equal(await card.evaluate((el) => innerWidth - el.getBoundingClientRect().right), 16, 'with the task closed, the card is back in the corner');
  assert.deepEqual(errors, []);
  console.log('guest asked: OK');
} finally {
  await browser.close();
}
