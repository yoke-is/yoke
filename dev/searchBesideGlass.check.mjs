// Headless check: ⌘K and the sidebar's magnifier open search to the right of the magnifier, its box
// level with it: with the sidebar open or folded, and in narrow windows. It follows a resize.
//   python3 scripts/check-ui.py --base origin/main -- node dev/searchBesideGlass.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
mkdirSync(out, { recursive: true });
const failed = [];
for (const [engine, type] of Object.entries({ chromium, webkit })) {
  const browser = await type.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const glass = page.locator('nav.side .command-launch');
    await glass.waitFor();
    const box = page.locator('.command-palette');
    const input = page.getByRole('combobox', { name: 'Search commands' });
    const beside = async (name) => {
      // Read together: the sidebar is drawn anew as the mock answers.
      const [g, b, i] = await page.evaluate(() => ['nav.side .command-launch', '.command-palette', '.command-search input'].map((s) => {
        const { x, y, width, height } = document.querySelector(s).getBoundingClientRect();
        return { x, y, width, height };
      }));
      const { width, height } = page.viewportSize();
      const at = `${engine}, ${name}: glass ${JSON.stringify(g)}, palette ${JSON.stringify(b)}`;
      try {
        const gap = b.x - (g.x + g.width);
        assert.ok(gap >= 0 && gap <= 16, `to the right of the magnifier (${gap}px away)`);
        assert.ok(Math.abs(i.y + i.height / 2 - (g.y + g.height / 2)) <= 2, 'its box is level with the magnifier');
        assert.ok(b.y >= 0 && b.x + b.width <= width && b.y + b.height <= height, 'all of it is in the window');
      } catch (e) { failed.push(`${at}: ${e.message}`); }
    };
    const open = async (name, how) => {
      await how();
      await input.waitFor();
      await beside(name);
      if (engine === 'chromium') await page.screenshot({ path: `${out}/${tag}-${name.replaceAll(' ', '-')}.png` });
    };
    const key = () => page.keyboard.press('Meta+k');
    const close = async () => { await page.keyboard.press('Escape'); await box.waitFor({ state: 'detached' }); };
    await open('open sidebar', key);
    await page.setViewportSize({ width: 700, height: 820 });
    await page.waitForTimeout(300);
    await beside('narrowed while open');
    await close();
    await open('narrow 700', () => glass.click());
    await close();
    await page.setViewportSize({ width: 420, height: 560 });
    await open('narrow 420', key);
    await close();
    await page.setViewportSize({ width: 1280, height: 820 });
    await page.locator('nav.side .side-toggle').click();
    await page.locator('nav.side.collapsed').waitFor();
    await page.waitForTimeout(300);
    await open('folded sidebar', key);
    await close();
    await open('folded from the icon', () => glass.click());
    await input.fill('board');
    await page.locator('.command-option').first().waitFor();
    await close();
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
}
assert.deepEqual(failed, []);
console.log('ok search opens beside the magnifier');
