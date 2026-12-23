// Headless check: a press on an open card's control acts even when the card redraws between the
// press and its release (its read lands, or a poll brings a change). Presses the card's Close,
// reopens the card while the mouse is down so its read lands and redraws, releases, and expects
// the card closed. Asserts on every run, so --base origin/main reports main's own result.
//   python3 scripts/check-ui.py --base origin/main -- node dev/cardPressRedraw.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const still = async (page) => {
  // The panel redraws as the task's details arrive; wait until it holds still.
  let last = '';
  for (let i = 0; i < 40; i++) {
    const now = await page.locator('.drawer').innerHTML().catch(() => '');
    if (now && now === last) return;
    last = now;
    await page.waitForTimeout(150);
  }
};
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&silent=1&update=none&relay=up`);
  await page.locator('html[data-mock-ready] .window').waitFor();
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  const card = page.locator('main.board .card:not(.epic-card)').first();
  const id = await card.getAttribute('data-bead-id');
  await card.click();
  await page.locator('.drawer .task-assignee').waitFor();
  await still(page);

  const close = page.locator('.drawer button.close');
  await close.hover();
  await page.evaluate(() => { document.querySelector('.drawer button.close').dataset.pressed = '1'; });
  await page.mouse.down();
  // Reopen the card while the button is held: its read lands and the board draws again.
  await page.evaluate(async (bead) => (await import('/src/board.ts')).openBead(bead), id);
  await page.waitForTimeout(1500);
  const kept = await page.evaluate(() => !!document.querySelector('.drawer button.close[data-pressed]'));
  await page.screenshot({ path: `${out}/card-press-held-${tag}.png` });
  await page.mouse.up();
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${out}/card-press-released-${tag}.png` });
  const open = await page.locator('.drawer:not([hidden])').count();
  console.log(JSON.stringify({ tag, id, keptPressedButton: kept, drawersOpenAfterRelease: open }));
  assert.equal(kept, true, 'the pressed Close stays on the page while the card is held');
  assert.equal(open, 0, 'releasing the press on Close closes the card');
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
