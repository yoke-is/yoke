// Headless check: + Epic and + Task sit at the right of the Board's filter row, wide and narrow, work
// from the keyboard, and add a card of their type.
//   python3 scripts/check-ui.py -- node dev/boardAdd.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const [size, width] of [['wide', 1440], ['narrow', 760], ['phone', 375]]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 2 });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(process.env.YOKE_MOCK_URL);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const prompt = page.locator('.update-prompt');
    if (await prompt.count()) await prompt.locator('button').first().click();
    // The Mac window is never narrower than 760; a phone has the web app, with no sidebar beside the Board.
    if (size === 'phone') await page.locator('button[aria-label*="sidebar" i]').first().click();
    await page.locator('.build-bar button', { hasText: 'Board' }).first().click();
    const bar = page.locator('.board-filters');
    await page.locator('.board-view .card').first().waitFor();
    for (const [kind, words] of [['epic', 'Plan the launch'], ['task', 'Water the plants']]) {
      const button = bar.getByRole('button', { name: `New ${kind}`, exact: true });
      await button.focus();
      await page.keyboard.press('Enter');
      const title = bar.getByRole('textbox', { name: `New ${kind}` });
      await title.waitFor();
      assert.ok(await title.evaluate((el) => el === document.activeElement), 'the title has the focus');
      const form = await bar.locator('.new-item').boundingBox();
      assert.ok(form.x >= 0 && form.x + form.width <= width, `the form fits (${form.x}..${form.x + form.width} of ${width})`);
      await page.keyboard.press('Escape');
      assert.equal(await bar.locator('.new-item').count(), 0, 'Escape closes it');
      assert.ok(await button.evaluate((el) => el === document.activeElement), 'and gives the focus back');
      await page.keyboard.press('Enter');
      await page.keyboard.type(words);
      await page.screenshot({ path: `${out}/board-add-${kind}-${size}-${tag}.png` });
      await page.keyboard.press('Enter');
      await page.locator('.board-toast', { hasText: `Added ${kind}-` }).waitFor();
      await page.locator('.drawer').waitFor();
      await page.screenshot({ path: `${out}/board-added-${kind}-${size}-${tag}.png` });
    }
    const row = await bar.boundingBox();
    const last = await bar.locator('.add-item').last().boundingBox();
    console.log(size, { rowRight: Math.round(row.x + row.width), buttonsRight: Math.round(last.x + last.width) });
    assert.ok(Math.abs(row.x + row.width - (last.x + last.width)) < 2, 'the buttons end the row');
    assert.deepEqual(errors, []);
    await context.close();
  }
} finally {
  await browser.close();
}
