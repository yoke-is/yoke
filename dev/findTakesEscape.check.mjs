// Headless check that one Escape closes Find while a sketch's own search is open behind it, and that
// Escape in the sketch still closes that search once Find is closed. In Chromium and WebKit.
//   python3 scripts/check-ui.py --base origin/main -- node dev/findTakesEscape.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { openReplies } from './threadFixture.mjs';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const failed = [];
for (const [name, engine] of Object.entries({ chromium, webkit })) {
  const browser = await engine.launch({ headless: true, ...(name === 'chromium' && process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?media`);
    await openReplies(page, 'Option A');
    const media = page.locator('.message-media', { has: page.locator('img[alt="Option A"]') }).first();
    await media.waitFor();
    await media.locator('img').hover();
    await media.getByRole('button', { name: 'Sketch' }).click();
    const sketch = page.locator('.inline-sketch');
    const canvas = sketch.locator('canvas.interactive');
    await canvas.waitFor({ timeout: 20000 });
    await page.waitForTimeout(1500);
    // Find doesn't open over a sketch that fills the window.
    await sketch.getByRole('button', { name: 'Collapse sketch back above the message box' }).click();
    await canvas.scrollIntoViewIfNeeded();
    await canvas.click();
    await page.keyboard.press('Meta+f');
    const sketchSearch = sketch.locator('.layer-ui__search');
    await sketchSearch.waitFor();

    // No click in between: one outside the sketch's search closes it.
    await page.keyboard.press('Meta+k');
    const find = page.locator('.command-palette');
    await find.waitFor();
    assert.equal(await sketchSearch.count(), 1, "the sketch's search is open behind Find");
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${out}/${name}-one-escape-${tag}.png` });
    assert.equal(await find.count(), 0, 'one Escape closes Find');
    assert.equal(await sketchSearch.count(), 1, "and leaves the sketch's search open");

    await page.keyboard.press('Escape');
    await sketchSearch.waitFor({ state: 'detached', timeout: 3000 });
    assert.equal(await sketch.count(), 1, 'the sketch itself stays');
    assert.deepEqual(errors, []);
    console.log(`${name}: OK`);
  } catch (e) {
    failed.push(name);
    console.error(`${name}: ${e.message}`);
  } finally {
    await browser.close();
  }
}
if (failed.length) process.exit(1);
