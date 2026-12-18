// Headless check: when bd's reads fail (as bd timing out on a loaded Mac), the Board and an open
// task keep what they showed, with a one-line notice, instead of an error page.
//   python3 scripts/check-ui.py -- node dev/bdSlow.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const timedOut = { kind: 'timeout', message: 'timed out: /opt/homebrew/bin/bd: timed out after 30s' };
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  const card = page.locator('.board-view .card:not(.epic-card)').first();
  await card.waitFor();
  const cards = await page.locator('.board-view .card').count();

  // The task read once, then bd starts failing: reopening it keeps its last copy.
  await card.click();
  await page.locator('.drawer .task-section').first().waitFor();
  await page.locator('.drawer button.close').click();
  await page.evaluate((e) => { window.__bdFails = e; }, timedOut);
  await card.click();
  const taskNote = page.locator('.drawer .task-refresh-note');
  await taskNote.waitFor({ timeout: 10000 });
  assert.match(await taskNote.textContent(), /Couldn't refresh this task \(bd took too long\)\. Showing the last copy\./);
  assert.equal(await page.locator('.drawer .error').count(), 0, 'no error page in the task panel');
  await page.screenshot({ path: `${out}/task-refresh-failed.png` });
  await page.locator('.drawer button.close').click();

  // A task never read before is drawn from the Board's list, with a line where its comments go.
  const other = page.locator('.board-view .card:not(.epic-card)').nth(1);
  const title = ((await other.locator('button.t').textContent()) ?? '').trim();
  await other.click();
  const fromList = page.locator('.drawer .task-from-list');
  await fromList.waitFor({ timeout: 10000 });
  assert.match(await fromList.textContent(), /Couldn't read this task's comments \(bd took too long\)\. Trying again\./);
  assert.equal(await page.locator('.drawer .error').count(), 0, 'no error page for a task on the list');
  assert.equal((await page.locator('.drawer .title-edit').inputValue()).trim(), title);
  for (const width of [760, 1440]) {
    await page.setViewportSize({ width, height: 860 });
    await page.screenshot({ path: `${out}/task-first-read-failed-${width}.png` });
  }
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.locator('.drawer button.close').click();

  // The Board's next poll fails too: the lanes stay, with one line over them.
  const boardNote = page.locator('.board-view .board-refresh-note');
  await boardNote.waitFor({ timeout: 10000 });
  assert.match(await boardNote.textContent(), /Couldn't refresh the tasks \(bd took too long\)\. Showing the last list\./);
  assert.equal(await page.locator('.board-view .board-state').count(), 0, 'no error page over the Board');
  assert.equal(await page.locator('.board-view .card').count(), cards, 'every card still shown');
  await page.screenshot({ path: `${out}/board-refresh-failed.png` });

  // bd answers again: Try again clears the notice.
  await page.evaluate(() => { delete window.__bdFails; });
  await boardNote.locator('button').click();
  await boardNote.waitFor({ state: 'detached', timeout: 10000 });
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
