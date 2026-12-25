// Headless check of the Library's labels in the mock: Yoke's own, giving one, filtering, renaming.
//   python3 scripts/check-ui.py -- node dev/libraryLabels.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?library=demo`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('nav.side').getByRole('button', { name: 'Library', exact: true }).click();
  const library = page.locator('main.library');
  await library.locator('.lib-item').first().waitFor();
  await page.getByRole('button', { name: 'Normal', exact: true }).click();
  await library.locator('input[type=file]').first().setInputFiles({ name: 'landing.html', mimeType: 'text/html', buffer: Buffer.from('<h1>Landing</h1>') });
  const item = (title) => library.locator('.lib-item', { hasText: title });
  const labels = (title) => item(title).locator('.lib-label').allTextContents();
  await item('landing.html').waitFor();
  assert.deepEqual([await labels('landing.html'), await labels('Onboarding screen.png')], [['HTML'], ['Image']]);

  // Type two labels on one item, then pick one of them on the next.
  await page.getByRole('button', { name: 'Label Onboarding screen.png' }).click();
  await page.keyboard.type('Launch, Design review');
  await page.keyboard.press('Enter');
  await item('Onboarding screen.png').locator('.lib-label', { hasText: 'Launch' }).waitFor();
  await page.getByRole('button', { name: 'Label Launch checklist' }).click();
  await page.getByRole('button', { name: 'Add the label Launch' }).click();
  await page.screenshot({ path: `${out}/1-edit.png` });
  await page.keyboard.press('Enter');
  await item('Launch checklist').locator('.lib-label', { hasText: 'Launch' }).waitFor();
  assert.deepEqual(await labels('Onboarding screen.png'), ['Image', 'Launch', 'Design review']);
  for (const view of ['Compact', 'Expanded', 'Normal']) {
    await page.getByRole('button', { name: view, exact: true }).click();
    assert.deepEqual(await labels('Onboarding screen.png'), ['Image', 'Launch', 'Design review'], view);
    await page.screenshot({ path: `${out}/2-${view.toLowerCase()}.png` });
  }

  // Filter from the list of labels, then from an item.
  await page.getByRole('button', { name: 'Labels', exact: true }).click();
  await page.keyboard.type('laun');
  assert.equal(await library.locator('.lib-label-pick').count(), 1, 'the list is searched');
  await library.locator('.lib-label-pick').click();
  assert.equal(await library.locator('.lib-item').count(), 2);
  await page.getByLabel('Find a label').fill('');
  await page.screenshot({ path: `${out}/3-filter.png` });
  await page.getByRole('button', { name: 'Rename the label Launch' }).click();
  await page.keyboard.type('Release');
  await page.screenshot({ path: `${out}/4-rename.png` });
  await page.keyboard.press('Enter');
  await library.getByText('Renamed the label Launch to Release on 2 items.').waitFor();
  assert.deepEqual(await labels('Launch checklist'), ['Release']);
  assert.equal(await library.locator('.lib-item').count(), 2, 'the filter follows the new name');
  await library.getByRole('button', { name: 'Undo' }).click();
  await item('Launch checklist').locator('.lib-label', { hasText: 'Launch' }).waitFor();

  await page.setViewportSize({ width: 760, height: 620 });
  await page.getByRole('button', { name: 'Compact', exact: true }).click();
  await page.screenshot({ path: `${out}/5-small.png` });
  const over = await library.locator('.lib-item').evaluateAll((rows) => rows.filter((row) => {
    const box = (s) => row.querySelector(s).getBoundingClientRect();
    const [a, b] = [box('.lib-actions'), box('.lib-meta')];
    return a.right > b.left && a.left < b.right && a.bottom > b.top && a.top < b.bottom;
  }).length);
  assert.equal(over, 0, 'no row draws its details over its buttons');
  const wide = await library.evaluate((el) => el.scrollWidth - el.clientWidth);
  assert.ok(wide <= 0, `the Library is ${wide}px wider than its window`);
  await page.getByLabel('Find a label').press('Escape');
  assert.equal(await library.locator('.lib-labels-panel').count(), 0);
  assert.deepEqual(errors, []);
  console.log('library labels: ok');
} finally {
  await browser.close();
}
