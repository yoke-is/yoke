// Headless check: when bd times out after the first list, the Board keeps its cards with a
// one-line notice, and a task page still shows the task (?bd=timeout in the mock, then
// window.__bdTimeout).
//   python3 scripts/check-ui.py -- node dev/bdSlow.check.mjs OUT_DIR
// SHOTS_ONLY=1 takes the pictures without the checks (for a build from before the fix).
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const check = !process.env.SHOTS_ONLY;
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const width of [760, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 860 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?bd=timeout&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.getByRole('button', { name: 'Board', exact: true }).first().click();
    const card = page.locator('.board-view .card').first();
    await card.waitFor();
    const title = ((await card.locator('.title, h3, .card-title').first().textContent().catch(() => null)) ?? '').trim();
    // From now on bd times out. A task opened now can't be shown by bd.
    await page.evaluate(() => { window.__bdTimeout = true; });
    await card.click();
    await page.locator('.drawer').waitFor();
    await page.locator('.drawer .task-missing, .drawer .error').waitFor({ timeout: 15000 }).catch(() => {});
    await page.screenshot({ path: `${out}/task-${width}.png` });
    if (check) {
      assert.equal(await page.locator('.drawer .task-missing').textContent(), "Couldn't load this task's comments just now. Trying again.");
      assert.equal(await page.locator('.drawer .error').count(), 0);
      const shown = (await page.locator('.drawer .title-edit').inputValue().catch(() => null)) ?? (await page.locator('.drawer h2').textContent());
      if (title) assert.equal(shown?.trim(), title);
    }
    await page.locator('.drawer .close').click();
    // The board polls every 4 s; its next poll times out too.
    await page.locator('.board-problem, .board-state').first().waitFor({ timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${out}/board-${width}.png` });
    if (check) {
      assert.equal(await page.locator('.board-problem').textContent(), "Couldn't refresh the tasks just now. These are the last ones read; trying again.");
      assert.ok(await card.isVisible(), 'the cards stay');
      assert.equal(await page.getByText("Can't reach", { exact: false }).count(), 0);
      assert.deepEqual(errors, []);
    }
    await page.close();
  }
  console.log(check ? 'bd slow: OK' : 'bd slow: pictures taken');
} finally {
  await browser.close();
}
