import assert from 'node:assert/strict';
// Run: python3 scripts/check-ui.py -- node dev/boardKinds.check.mjs
// Show: Epics and Tasks narrow the lanes to one kind of card; an epic in a lane is a mist blue stack of cards with its mini board.
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
const out = process.env.BOARD_SHOTS ?? mkdtempSync(join(tmpdir(), 'board-kinds-'));
mkdirSync(out, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  await page.locator('.board-view .card').first().waitFor();
  await page.screenshot({ path: `${out}/board-kinds-both-${tag}.png` });
  const kinds = () => page.locator('.board-view .lane .card').evaluateAll((cs) => cs.map((c) => (c.classList.contains('epic-card') ? 'epic' : 'task')));
  const colours = await page.locator('.board-view .lane .card').evaluateAll((cs) =>
    cs.map((c) => ({ epic: c.classList.contains('epic-card'), bg: getComputedStyle(c).backgroundColor, shadow: getComputedStyle(c).boxShadow, board: !!c.querySelector('.epic-board') })),
  );
  const both = await kinds();
  assert(both.includes('epic') && both.includes('task'), 'The mock board shows both kinds at first');
  for (const c of colours) {
    assert.equal(c.bg, c.epic ? 'rgb(229, 239, 250)' : 'rgb(255, 255, 255)', c.epic ? 'An epic card is mist blue' : 'A task card is white');
    if (c.epic) assert(c.shadow.includes('3px 3px 0px 0px'), 'An epic card shows a second card edge peeking out');
    if (c.epic) assert(c.board, 'An epic card draws its mini board');
  }
  const item = (kind) => page.locator(`.board-filter-menu .filter-item[data-value="${kind}"]`);
  await page.locator('button[name="filter-show"]').click();
  await item('tasks').click();
  assert.deepEqual([...new Set(await kinds())], ['epic'], 'Unticking Tasks leaves the epics');
  assert(await item('epics').isDisabled(), "The one left can't be unticked");
  await page.screenshot({ path: `${out}/board-kinds-epics-${tag}.png` });
  await item('tasks').click();
  await item('epics').click();
  assert.deepEqual([...new Set(await kinds())], ['task'], 'Unticking Epics leaves the tasks');
  await page.screenshot({ path: `${out}/board-kinds-tasks-${tag}.png` });
  console.log({ screenshots: out, both: both.length });
} finally { await browser.close(); }
