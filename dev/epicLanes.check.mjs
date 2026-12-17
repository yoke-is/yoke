import assert from 'node:assert/strict';
// Run: python3 scripts/check-ui.py -- node dev/epicLanes.check.mjs
// Each open epic on the left also sits once in a status lane, as a card that can't be dragged.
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
  const left = await page.locator('.board-view .epics .epic[data-epic]').evaluateAll((es) => es.map((e) => e.dataset.epic));
  const inLanes = await page.locator('.board-view .lane .epic-card').evaluateAll((cs) =>
    cs.map((c) => ({ id: c.dataset.bead, lane: c.closest('.lane').dataset.column, status: c.dataset.status, drag: c.hasAttribute('data-drag') })),
  );
  console.log({ screenshots: out, left, inLanes });
  assert(left.length > 0, 'The mock board has epics');
  for (const id of left) assert.equal(inLanes.filter((c) => c.id === id).length, 1, `${id} sits in exactly one lane`);
  for (const c of inLanes) {
    assert.equal(c.lane, c.status, `${c.id} sits in the lane its status names`);
    assert.equal(c.drag, false, `${c.id} can't be dragged between lanes`);
  }
} finally { await browser.close(); }
