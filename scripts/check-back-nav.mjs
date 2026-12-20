// ⌘← in the dev mock: open a card on the Board, show its chat message, then go back to the Board
// with that card open. Run: python3 scripts/check-ui.py -- node scripts/check-back-nav.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
if (!process.env.YOKE_MOCK_URL || !process.argv[2]) throw Error('Set YOKE_MOCK_URL and pass a screenshot folder');
const out = process.argv[2];
const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {})});
try {
  const page = await browser.newPage({viewport:{width:1280,height:860}});
  await page.goto(process.env.YOKE_MOCK_URL + '?filed&silent=1&update=none');
  await page.locator('.build-views button[aria-label^="Board"]').click();
  await page.locator('.board .card').first().waitFor();
  // `?filed` seeds a reply that names this task, so its drawer lists that message.
  const title = 'Mock data for the board';
  await page.locator('.board .card', {hasText: title}).first().click();
  await page.locator('.drawer .mentions-toggle').waitFor({timeout: 15000});
  await page.locator('.drawer .mentions-toggle').click();
  await page.screenshot({path:`${out}/1-board-card.png`});
  await page.locator('.drawer .mention-jump').first().click();
  await page.locator('main.chat').waitFor();
  await page.screenshot({path:`${out}/2-message-in-chat.png`});
  // ⌘← from a text field is the caret's: the composer keeps it, and nothing navigates.
  await page.locator('.composer-wrap .vc-text').focus();
  await page.keyboard.press('Meta+ArrowLeft');
  await page.waitForTimeout(500);
  assert(await page.locator('main.chat').count(), 'a field\'s ⌘← must not navigate');
  await page.locator('.composer-wrap .vc-text').blur();
  await page.keyboard.press('Meta+ArrowLeft');
  const where = () => page.evaluate(async () => { const a = await import('/src/app.ts'); const b = await import('/src/board.ts'); return { view: a.state.view, task: b.boardTask(a.state.selected) }; });
  await page.waitForFunction(async () => (await import('/src/board.ts')).boardTask((await import('/src/app.ts')).state.selected) === 'yoke-7k2.7', null, {timeout: 15000});
  await page.locator('.board .drawer .mentions-toggle').waitFor();
  const back = await where();
  assert.deepEqual(back, {view: 'board', task: 'yoke-7k2.7'}, 'back on the Board with the same card open');
  await page.screenshot({path:`${out}/3-back-to-board-card.png`});
  // Once more: the Board as it was before the card opened.
  await page.keyboard.press('Meta+ArrowLeft');
  await page.waitForFunction(async () => (await import('/src/board.ts')).boardTask((await import('/src/app.ts')).state.selected) === null, null, {timeout: 15000});
  const before = await where();
  assert.deepEqual(before, {view: 'board', task: null});
  await page.screenshot({path:`${out}/4-back-to-board.png`});
  console.log(JSON.stringify({card: title, back, before}));
} finally { await browser.close(); }
