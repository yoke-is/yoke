// Headless check: Consult and Inform work like a recipients box. + lists who can be added, a pick
// leaves the box open for the next name, typing autocompletes, and each pill's x removes one.
//   python3 scripts/check-ui.py -- node dev/recipientsBox.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?members=3&photos&signedin=1&ownphoto&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  const card = page.locator('.board-view .card:not(.epic-card)').first();
  await card.waitFor();
  await card.click();
  const drawer = page.locator('.drawer');
  const rows = drawer.locator('.arci-rows').first();

  for (const [which, title] of [['consulted', 'Consulted'], ['informed', 'Informed']]) {
    const row = drawer.locator(`.arci-${which}`);
    const input = row.getByRole('combobox', { name: title, exact: true });
    const suggestions = row.getByRole('listbox', { name: `${title} suggestions` });
    const shown = () => row.locator('.arci-chip .arci-person').allTextContents();
    // Start from an empty list: remove whoever the mock put there.
    for (let n = await row.locator('.arci-chip').count(); n > 0; n--) {
      await row.locator('.arci-chip').first().hover();
      await row.locator('.arci-chip .arci-remove').first().click();
      await page.waitForFunction(([w, left]) => document.querySelectorAll(`.drawer .arci-${w} .arci-chip`).length === left, [which, n - 1]);
    }
    // The first one by picking from the list.
    await input.click();
    await suggestions.getByRole('option', { name: 'Sam Ortiz', exact: true }).click();
    await page.getByText(`Sam Ortiz is ${title} now.`).waitFor();
    // Close it, then + lists who is left without another click.
    await input.blur();
    await row.locator('.task-people-add').waitFor();
    await row.locator('.task-people-add').click();
    await suggestions.waitFor();
    assert.equal(await input.getAttribute('aria-expanded'), 'true', `${title}: + lists the people`);
    await drawer.screenshot({ path: `${out}/recipients-${which}-plus-lists${tag}.png` });
    // Two more by typing, one after the other, without pressing + again.
    for (const [typed, name] of [['pri', 'Priya Nair'], ['bo', 'Bo Chen']]) {
      await input.waitFor();
      assert.equal(await input.evaluate((el) => el === document.activeElement), true, `${title}: the box has focus for ${name}`);
      await page.keyboard.type(typed);
      await page.keyboard.press('Enter');
      await page.getByText(`${name} is ${title} now.`).waitFor();
    }
    assert.deepEqual(await shown(), ['Sam Ortiz', 'Priya Nair', 'Bo Chen'], `${title}: three people`);
    await rows.screenshot({ path: `${out}/recipients-${which}-three${tag}.png` });
    // Remove the middle one by its x.
    await input.blur();
    await row.locator('.arci-chip').nth(1).hover();
    await row.locator('.arci-chip').nth(1).locator('.arci-remove').click();
    await page.getByText(`Removed from ${title}.`).last().waitFor();
    await page.waitForFunction(([w]) => [...document.querySelectorAll(`.drawer .arci-${w} .arci-chip .arci-person`)].map((e) => e.textContent).join(',') === 'Sam Ortiz,Bo Chen', [which]);
  }
  await rows.screenshot({ path: `${out}/recipients-after-remove${tag}.png` });
  assert.deepEqual(errors, []);
  console.log('recipients box: OK', { out });
} finally {
  await browser.close();
}
