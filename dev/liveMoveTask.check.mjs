// Headless check: a needs-you task that asks the host to move the project to the live server offers
// Share's move button in its detail, the button moves the room, and the detail no longer says
// "You're told here".
//   python3 scripts/check-ui.py -- node dev/liveMoveTask.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const errors = [];
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?relay=up&update=none&livemove`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  await page.locator('.board-view .card', { hasText: 'Invite links point at the staging server' }).click();
  const needs = page.locator('.drawer .unblock.needs-you');
  const move = needs.locator('.unblock-move');
  await move.getByRole('button', { name: 'Move sharing to the live server', exact: true }).waitFor({ timeout: 15_000 });
  assert.equal(await page.locator('.drawer').getByText("You're told here", { exact: false }).count(), 0, 'no "You\'re told here" line');
  await needs.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/live-move-offered.png` });

  await move.getByRole('button', { name: 'Move sharing to the live server', exact: true }).click();
  // A move can't be undone, so it asks once more, as Share does.
  await move.getByText("Only sharing moves. It can't be moved back.").waitFor();
  await page.screenshot({ path: `${out}/live-move-confirm.png` });
  await move.getByRole('button', { name: 'Move sharing', exact: true }).click();
  await move.getByText("Sharing moved to Yoke's live server. The project's tasks and chat stay on this Mac.").waitFor({ timeout: 10_000 });
  const room = await page.evaluate(async () => (await import('/src/app.ts')).call('room_view', { id: '01SEEDLOCAL' }));
  assert.equal(room.movable, false, 'the room is no longer on the test server');
  assert.equal(room.moved, true, 'the room moved');
  await page.screenshot({ path: `${out}/live-move-done.png` });
  assert.deepEqual(errors, []);
  console.log('live move task: OK');
} finally {
  await browser.close();
}
