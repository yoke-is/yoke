import assert from 'node:assert/strict';
// Run: python3 scripts/check-ui.py -- node dev/boardHeaders.check.mjs
// Show: each lane heading's status name is bold and its count plain, with epics counted first.
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
const out = process.env.BOARD_SHOTS ?? mkdtempSync(join(tmpdir(), 'board-headers-'));
mkdirSync(out, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  await page.locator('.board-view .lane .card').first().waitFor();
  await page.locator('.board-view .lanes').screenshot({ path: `${out}/board-headers-${tag}.png` });
  const heads = await page.locator('.board-view .lane > h3').evaluateAll((hs) =>
    hs.map((h) => {
      const span = h.querySelector('span');
      return { name: h.firstChild.textContent, count: span.textContent, nameWeight: Number(getComputedStyle(h).fontWeight), countWeight: Number(getComputedStyle(span).fontWeight) };
    }),
  );
  for (const h of heads) {
    assert(h.nameWeight >= 600, `${h.name} is bold (${h.nameWeight})`);
    assert.equal(h.countWeight, 400, `${h.name}'s count ${h.count} is plain`);
  }
  const withEpics = heads.filter((h) => /epic/.test(h.count));
  assert(withEpics.length > 0, 'The mock board has a lane holding an epic');
  for (const h of withEpics) assert.match(h.count, /^\d+ epics?, \d+ tasks?$/, `${h.name} counts its epics first`);
  for (const h of heads.filter((x) => !withEpics.includes(x))) assert.match(h.count, /^\d+$/, `${h.name}, with no epic, keeps a bare count`);
  // The Epics strip's heading shares the rule, when the board shows the strip.
  const strip = await page.locator('.board-view .epics > h3 span').evaluateAll((ss) => ss.map((s) => Number(getComputedStyle(s).fontWeight)));
  for (const w of strip) assert.equal(w, 400, 'The Epics strip count is plain');
  console.log({ screenshots: out, heads });
} finally { await browser.close(); }
