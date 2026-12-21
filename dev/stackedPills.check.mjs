// Headless check: an epic panel's stacked task pills are as wide as the widest in their column,
// with room between them.
//   python3 scripts/check-ui.py --base origin/main -- node dev/stackedPills.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?hooli&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  await page.locator('.board-view .lane .epic-card').first().waitFor();
  // The epic whose card stacks the most tasks in one status column.
  const index = await page.$$eval('.board-view .lane .epic-card', (epics) => {
    const most = epics.map((e) => Math.max(0, ...[...e.querySelectorAll('.status-col')].map((c) => c.querySelectorAll('.task-bar').length)));
    return most.indexOf(Math.max(...most));
  });
  await page.locator('.board-view .lane .epic-card').nth(index).click();
  const board = page.locator('.drawer .epic-board.titled');
  await board.waitFor();
  await page.waitForTimeout(300);
  const columns = await board.evaluate((b) =>
    [...b.querySelectorAll('.status-col')].map((c) => {
      const pills = [...c.querySelectorAll('.bead-pill')].map((p) => p.getBoundingClientRect());
      return {
        widths: pills.map((r) => Math.round(r.width)),
        gaps: pills.slice(1).map((r, i) => Math.round((r.top - pills[i].bottom) * 10) / 10),
      };
    }),
  );
  console.log(tag, JSON.stringify(columns));
  await board.screenshot({ path: `${out}/stacked-pills-${tag}.png` });
  if (tag !== 'before') {
    const stacked = columns.filter((c) => c.widths.length > 1);
    assert.ok(stacked.length, 'some column stacks more than one pill');
    for (const c of stacked) {
      assert.equal(new Set(c.widths).size, 1, `equal widths: ${c.widths}`);
      for (const g of c.gaps) assert.ok(g >= 4, `gap ${g}px`);
    }
  }
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
