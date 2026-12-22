import assert from 'node:assert/strict';
// Run: python3 scripts/check-ui.py -- node dev/epicLanes.check.mjs
// The board has no Epics column: each open epic sits once in a status lane, the one its status names.
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
const out = process.env.BOARD_SHOTS ?? mkdtempSync(join(tmpdir(), 'epic-lanes-'));
mkdirSync(out, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  await page.locator('.board-view .card').first().waitFor();
  await page.screenshot({ path: `${out}/epic-lanes-${tag}.png` });
  const column = await page.locator('.board-view .epics').count();
  const inLanes = await page.locator('.board-view .lane .epic-card').evaluateAll((cs) =>
    cs.map((c) => ({ id: c.dataset.bead, lane: c.closest('.lane').dataset.column, status: c.dataset.status, drag: c.hasAttribute('data-drag') })),
  );
  console.log({ screenshots: out, column, inLanes });
  assert.equal(column, 0, 'The board has no Epics column');
  assert(inLanes.length > 0, 'The mock board has epics');
  for (const c of inLanes) assert.equal(inLanes.filter((o) => o.id === c.id).length, 1, `${c.id} sits in exactly one lane`);
  for (const c of inLanes) {
    assert.equal(c.lane, c.status, `${c.id} sits in the lane its status names`);
  }
  // An epic's card is tinted, a task's is white, whatever the Mac's appearance (the app has one theme).
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    const colours = (sel) => page.locator(sel).evaluateAll((cs) => [...new Set(cs.map((c) => getComputedStyle(c).backgroundColor))]);
    assert.deepEqual(await colours('.board-view .lane .card:not(.epic-card)'), ['rgb(255, 255, 255)'], `task cards, ${colorScheme}`);
    assert.deepEqual(await colours('.board-view .lane .epic-card'), ['rgb(235, 230, 249)'], `epic cards, ${colorScheme}`);
    await page.screenshot({ path: `${out}/epic-lanes-${tag}-${colorScheme}.png` });
  }
} finally { await browser.close(); }
