// Headless check: + Epic and + Task sit at the right of the Board's filter row, wide and narrow, work
// from the keyboard, and add a card of their type.
//   python3 scripts/check-ui.py -- node dev/boardAdd.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
// Read in one step: the Board may redraw between finding an element and measuring it.
const focused = (page, name) => page.evaluate((name) => document.activeElement?.closest('.board-filters') && document.activeElement.getAttribute('aria-label') === name && document.activeElement.tagName, name);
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
    await page.locator('.view-toggle button[aria-label^="Build"]').click();
    const bar = page.locator('.board-filters');
    await page.locator('.board-view .card').first().waitFor();
    for (const [kind, words] of [['epic', 'Plan the launch'], ['task', 'Water the plants']]) {
      const button = bar.getByRole('button', { name: `New ${kind}`, exact: true });
      await button.focus();
      await page.keyboard.press('Enter');
      const title = bar.getByRole('textbox', { name: `New ${kind}` });
      await title.waitFor();
      assert.equal(await focused(page, `New ${kind}`), 'INPUT', 'the title has the focus');
      const form = await page.evaluate(() => {
        const { x, width } = document.querySelector('.board-filters .new-item').getBoundingClientRect();
        return { x, width };
      });
      assert.ok(form.x >= 0 && form.x + form.width <= width, `the form fits (${form.x}..${form.x + form.width} of ${width})`);
      await page.keyboard.press('Escape');
      assert.equal(await bar.locator('.new-item').count(), 0, 'Escape closes it');
      assert.equal(await focused(page, `New ${kind}`), 'BUTTON', 'and gives the focus back');
      await page.keyboard.press('Enter');
      await page.keyboard.type(words);
      await page.screenshot({ path: `${out}/board-add-${kind}-${size}-${tag}.png` });
      await page.keyboard.press('Enter');
      await page.locator('.board-toast', { hasText: `Added ${kind}-` }).waitFor();
      await page.locator('.drawer').waitFor();
      await page.screenshot({ path: `${out}/board-added-${kind}-${size}-${tag}.png` });
    }
    // A message about the open card redraws the Board under a half-typed title: the next words still go in it.
    await bar.getByRole('button', { name: 'New task', exact: true }).focus();
    await page.keyboard.press('Enter');
    await page.keyboard.type('Water');
    await page.evaluate(async () => {
      document.querySelector('.new-item-title').dataset.old = '';
      const { state } = await import('/src/app.ts');
      window.__agentPosts(state.selected, `Working on ${document.querySelector('.drawer').dataset.card} now`);
    });
    await page.locator('.new-item-title:not([data-old])').waitFor();
    await page.keyboard.type(' the plants');
    assert.equal(await bar.locator('.new-item-title').inputValue(), 'Water the plants', 'typing goes on in the form');
    await page.keyboard.press('Escape');
    const { row, last } = await page.evaluate(() => {
      const right = (el) => el.getBoundingClientRect().right;
      return { row: right(document.querySelector('.board-filters')), last: right([...document.querySelectorAll('.board-filters .add-item')].at(-1)) };
    });
    console.log(size, { rowRight: Math.round(row), buttonsRight: Math.round(last) });
    assert.ok(Math.abs(row - last) < 2, 'the buttons end the row');
    assert.deepEqual(errors, []);
    await context.close();
  }
} finally {
  await browser.close();
}
