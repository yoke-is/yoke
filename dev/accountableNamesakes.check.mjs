// Headless check: two people in the room share a name, and the Accountable picker offers each of
// them, told apart, and keeps the one picked.
//   python3 scripts/check-ui.py -- node dev/accountableNamesakes.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?members=2&namesakes&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  await page.locator('.board-view .card', { hasText: 'Ask for microphone access' }).locator('button.t').click();
  const drawer = page.locator('.drawer');
  // Accountable always names someone: the x on who it is opens the box.
  await drawer.locator('.accountable-label .arci-remove').click();
  const accountable = drawer.getByRole('combobox', { name: 'Accountable', exact: true });
  await accountable.click();
  const options = drawer.getByRole('listbox', { name: 'Accountable suggestions' }).getByRole('option');
  await options.first().waitFor();
  const names = await options.locator('.task-people-name').allTextContents();
  console.log(names);
  const sams = names.filter((n) => n.startsWith('Sam Ortiz'));
  assert.equal(sams.length, 2, 'both people called Sam Ortiz are offered');
  assert.notEqual(sams[0], sams[1], 'and told apart');
  await drawer.screenshot({ path: `${out}/accountable-namesakes-open.png` });
  await options.filter({ hasText: sams[1] }).click();
  await page.getByText('Sam Ortiz is Accountable now.').waitFor();
  const chip = (await drawer.locator('.accountable-label .arci-chip').first().getAttribute('data-label'))?.trim();
  assert.equal(chip, sams[1], 'the second one stays picked');
  await drawer.locator('.arci-rows').screenshot({ path: `${out}/accountable-namesakes-picked.png` });
  assert.deepEqual(errors, []);
  console.log('ok', { picked: chip, out });
} finally {
  await browser.close();
}
