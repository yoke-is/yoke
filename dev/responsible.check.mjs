// Headless check: a task nobody is Responsible for stays in Backlog. Dragging it to In progress
// is refused with the reason, and Start now asks the Concierge to assign an agent instead.
//   python3 scripts/check-ui.py -- node dev/responsible.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  const card = page.locator('.board-view [data-bead="yoke-7k2.6"]');
  await card.waitFor();
  assert.equal(await page.locator('.board-view [data-column="backlog"] [data-bead="yoke-7k2.6"]').count(), 1, 'starts in Backlog');

  // Drag it onto In progress: refused, and it stays where it was.
  const from = await card.boundingBox();
  const lane = await page.locator('.board-view [data-column="in_progress"]').boundingBox();
  // On the title, not the id pill, which opens the card itself.
  await page.mouse.move(from.x + 40, from.y + from.height - 20);
  await page.mouse.down();
  await page.mouse.move(lane.x + 40, lane.y + 80, { steps: 8 });
  await page.mouse.up();
  const toast = page.locator('.board-toast');
  await toast.waitFor();
  assert.match(await toast.textContent(), /Nobody is Responsible for this task yet/);
  assert.equal(await page.locator('.board-view [data-column="backlog"] [data-bead="yoke-7k2.6"]').count(), 1, 'still in Backlog');
  await page.screenshot({ path: `${out}/drag-refused.png` });

  // Start now asks the Concierge to assign someone; the task stays in Backlog.
  await page.waitForTimeout(300);
  await card.click();
  const start = page.locator('.drawer button.start-task');
  await start.waitFor();
  await start.click();
  await page.locator('.drawer', { hasText: 'Asked the Concierge to assign an agent' }).waitFor();
  assert.equal(await page.locator('.board-view [data-column="backlog"] [data-bead="yoke-7k2.6"]').count(), 1, 'Start now leaves it in Backlog');
  await page.screenshot({ path: `${out}/start-asks-concierge.png` });
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
