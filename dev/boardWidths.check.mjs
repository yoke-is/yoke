import assert from 'node:assert/strict';
// Run: python3 scripts/check-ui.py -- node dev/boardWidths.check.mjs
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
const out = process.env.BOARD_SHOTS ?? mkdtempSync(join(tmpdir(), 'board-widths-'));
mkdirSync(out, { recursive: true });
console.log({ screenshots: out });
const browser = await chromium.launch({ headless: true });
try {
  for (const width of [760, 1000, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor();
    await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
    await page.locator('.board-view .card').first().waitFor();
    const sizes = await page.locator('.board-view .lane').evaluateAll(lanes => lanes.map(l => l.getBoundingClientRect().width));
    await page.screenshot({ path: `${out}/board-${width}.png` });
    console.log({ width, lanes: sizes });
    assert(sizes.every(w => w >= 220), 'Status lanes must remain readable');
    const reachable = await page.locator('.board-main').evaluate(main => {
      main.scrollLeft = main.scrollWidth;
      const last = main.querySelector('.lane:last-child').getBoundingClientRect();
      const bounds = main.getBoundingClientRect();
      return last.right <= bounds.right + 1;
    });
    assert(reachable, 'The last lane must be reachable by scrolling the Board');
    await page.close();
  }
} finally { await browser.close(); }
