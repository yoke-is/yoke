// Headless check that a redraw between mouse press and release doesn't swallow the click, in
// Chromium and WebKit: press a sidebar button, redraw, release, and the click still lands.
//   python3 scripts/check-ui.py -- node dev/pressRedraw.check.mjs
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  await page.goto(`${process.env.YOKE_MOCK_URL}?library=demo`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const library = page.locator('nav.side').getByRole('button', { name: 'Library', exact: true });
  const box = await library.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  // The same module the app runs, so this is the app's own redraw.
  await page.evaluate(async () => (await import('/src/app.ts')).render());
  await page.mouse.up();
  await page.locator('main.library').waitFor({ timeout: 5000 });
  // A redraw asked for during the press still happens after it.
  const before = await page.evaluate(() => (window.__drawn = 0, new MutationObserver(() => window.__drawn++).observe(document.body, { childList: true, subtree: true })));
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.evaluate(async () => (await import('/src/app.ts')).render());
  const held = await page.evaluate(() => window.__drawn);
  await page.mouse.up();
  await page.waitForFunction(() => window.__drawn > 0, null, { timeout: 2000 });
  assert.equal(before, undefined);
  assert.equal(held, 0, 'no redraw while the button is down');
  console.log(`${engine.name()}: the click landed through a redraw, and the held redraw ran after release`);
  await browser.close();
}
