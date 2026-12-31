import assert from 'node:assert/strict';
// Run: python3 scripts/check-ui.py -- node dev/boardWidths.check.mjs
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright-core';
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

// A word longer than its column wraps where it is read, and no column scrolls sideways.
for (const engine of [chromium, webkit]) for (const colorScheme of ['light', 'dark']) {
  const browser = await engine.launch({ headless: true });
  try {
    for (const width of [1280, 900, 700]) {
      const page = await browser.newPage({ viewport: { width, height: 800 }, colorScheme });
      await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&silent=1&update=none`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
      await page.locator('.board-view .epic-card').first().waitFor();
      assert.equal(await page.locator('html').getAttribute('data-theme'), colorScheme);
      // Written and measured in one step: a redraw puts the mock's own words back.
      const columns = await page.evaluate(() => {
        const long = 'a_slow_sign_in_check_doesnt_hold_the_concierges_connection'.repeat(3);
        for (const words of document.querySelectorAll('.lane-cards .card :is(.t, .why, .line)')) words.append(` ${long}`);
        return [...document.querySelectorAll('.lane-cards')].map((column) => {
          column.scrollLeft = 50;
          const right = column.getBoundingClientRect().right;
          const words = [...column.querySelectorAll('.card :is(.t, .why, .line)')];
          return {
            column: column.parentElement.dataset.column, words: words.length,
            inside: column.scrollWidth, outside: column.clientWidth, moved: column.scrollLeft,
            cut: words.filter((w) => w.scrollWidth > w.clientWidth + 1 || w.getBoundingClientRect().right > right + 1).length,
          };
        });
      });
      console.log({ engine: engine.name(), colorScheme, width, columns });
      assert.equal(columns.length, 4);
      for (const c of columns) {
        assert(c.words > 0, `${c.column} has no card to test`);
        assert(c.inside <= c.outside && c.moved === 0, `${c.column} scrolls sideways at ${width}px in ${engine.name()}`);
        assert.equal(c.cut, 0, `${c.column} cuts off a long word at ${width}px in ${engine.name()}`);
      }
      await page.screenshot({ path: `${out}/wrapped-${colorScheme}-${engine.name()}-${width}.png` });
      // The copy that follows the pointer is drawn outside the Board, so it wraps by its own rule.
      const dragged = await page.evaluate(() => {
        const card = document.querySelector('.lane-cards .card[data-drag]:not(.epic-card)');
        card.querySelector('.t').textContent = 'a_slow_sign_in_check_doesnt_hold_the_concierges_connection'.repeat(3);
        const fire = (type, target, x) => target.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, clientX: x, clientY: 20 }));
        fire('pointerdown', card, 20);
        fire('pointermove', document.body, 60);
        const ghost = document.querySelector('.card-ghost');
        const paint = document.createElement('div');
        paint.style.backgroundColor = 'var(--white)';
        paint.style.boxShadow = '0 0 0 1px var(--rule-strong), 0 8px 20px rgb(var(--shade) / 0.16)';
        document.body.append(paint);
        const size = ghost && {
          inside: ghost.scrollWidth, outside: ghost.clientWidth,
          background: getComputedStyle(ghost).backgroundColor, expected: getComputedStyle(paint).backgroundColor,
          shadow: getComputedStyle(ghost).boxShadow, expectedShadow: getComputedStyle(paint).boxShadow,
        };
        paint.remove();
        fire('pointerup', document.body, 60);
        return size;
      });
      assert(dragged, 'Dragging a card must show its copy');
      assert.equal(dragged.background, dragged.expected, `Dragged card follows ${colorScheme} background`);
      assert.equal(dragged.shadow, dragged.expectedShadow, `Dragged card follows ${colorScheme} shadow`);
      assert(dragged.inside <= dragged.outside, `A dragged card's long word spills out at ${width}px in ${engine.name()}: ${JSON.stringify(dragged)}`);
      await page.close();
    }
  } finally { await browser.close(); }
}
