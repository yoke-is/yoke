// Headless check: a task nobody is Responsible for stays in Backlog. Dragging it to In progress
// is refused with the reason, and Start now stays greyed until a Responsible is picked; then it
// moves the task to In progress. Each RACI row's ?, the RACI heading's and Needs you's open their
// explanation in place.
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
  // A board redraw can replace the card between finding it and measuring it: measure once it stays put.
  let from = null;
  for (let i = 0; i < 50 && !from; i++) from = await card.boundingBox() ?? (await page.waitForTimeout(100), null);
  assert.ok(from, 'the card is laid out');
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

  // Start now is greyed while nobody is Responsible.
  await page.waitForTimeout(300);
  await card.click();
  const start = page.locator('.drawer button.start-task');
  await start.waitFor();
  assert.equal(await start.isDisabled(), true, 'Start now greyed with nobody Responsible');
  await page.locator('.drawer .start-why', { hasText: 'Pick who is Responsible to start it.' }).waitFor();
  await page.locator('.drawer .arci-rows').screenshot({ path: `${out}/start-greyed.png` });

  // Each ? explains its term in place; none opens a chat.
  for (const term of ['RACI', 'Accountable', 'Responsible', 'Consulted', 'Informed']) {
    const help = page.locator(`.drawer button.term-help[aria-label="What is ${term}?"]`);
    if (!(await help.count())) { assert.notEqual(term, 'Responsible', 'the Responsible row has a ?'); continue; }
    await help.click();
    const id = await help.getAttribute('aria-controls');
    assert.equal(await page.locator(`#${id}`).isVisible(), true, `${term} explanation shows`);
  }
  await page.locator('.drawer .arci-rows').screenshot({ path: `${out}/raci-help-open.png` });

  // Pick a Responsible: Start now turns on, and moves the task to In progress.
  await page.locator('.drawer .assignee-pick').click();
  const option = page.locator('.drawer .task-people-option').first();
  await option.waitFor();
  await option.click();
  await page.waitForFunction(() => !document.querySelector('.drawer button.start-task')?.disabled);
  await page.locator('.drawer .arci-rows').screenshot({ path: `${out}/start-enabled.png` });
  await page.locator('.drawer button.start-task').click();
  await page.locator('.board-view [data-column="in_progress"] [data-bead="yoke-7k2.6"]').waitFor();
  await page.screenshot({ path: `${out}/started.png` });

  // Needs you's ? sits beside its heading and explains the section.
  await page.evaluate(async () => (await import('/src/board.ts')).openBead('yoke-7k2.7'));
  const needs = page.locator('.drawer section.needs-you');
  await needs.waitFor();
  const needsHelp = needs.locator('button.term-help[aria-label="What is Needs you?"]');
  await needsHelp.click();
  await needs.locator('.term-help-text', { hasText: 'only you can do' }).waitFor();
  await needs.screenshot({ path: `${out}/needs-you-help-open.png` });
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
