// Headless check: a task's people fields show each person as a pill with their face, and the x
// that removes one appears only while the pointer is over that pill.
//   python3 scripts/check-ui.py -- node dev/peoplePills.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?members=3&photos&signedin=1&ownphoto&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  const card = page.locator('.board-view .card:not(.epic-card)').first();
  await card.waitFor();
  await card.click();
  const drawer = page.locator('.drawer');
  const consulted = drawer.locator('.arci-consulted');
  const input = drawer.getByRole('combobox', { name: 'Consulted', exact: true });
  for (const name of ['Sam Ortiz', 'Priya Nair']) {
    // Once someone is listed, + opens the box for the next.
    if (!(await input.count())) await consulted.locator('.task-people-add').click();
    await input.click();
    await drawer.getByRole('listbox', { name: 'Consulted suggestions' }).getByRole('option', { name, exact: true }).click();
    await page.getByText(`${name} is Consulted now.`).waitFor();
  }
  const pills = consulted.locator('.arci-chip');
  assert.equal(await pills.count(), 2, 'two people are Consulted');
  assert.deepEqual(await consulted.locator('.arci-chip .arci-person').allTextContents(), ['Sam Ortiz', 'Priya Nair']);
  assert.equal(await pills.locator('.member-avatar').count(), 2, 'each pill has a face');
  // Sam has a photo in the mock; Priya shows her initials.
  await pills.first().locator('.member-avatar img').waitFor();
  assert.equal((await pills.nth(1).locator('.member-avatar').textContent())?.trim(), 'PN');

  const x = (i) => pills.nth(i).locator('.arci-remove');
  const opacity = (i) => x(i).evaluate((el) => getComputedStyle(el).opacity);
  await page.mouse.move(5, 5);
  assert.deepEqual([await opacity(0), await opacity(1)], ['0', '0'], 'no x shows until the pointer is over a pill');
  await pills.nth(1).hover();
  assert.deepEqual([await opacity(0), await opacity(1)], ['0', '1'], 'the hovered pill shows its x');
  const rows = drawer.locator('.arci-rows');
  await (await rows.count() ? rows.first() : consulted).screenshot({ path: `${out}/people-pills-hover.png` });

  await x(1).click();
  await page.getByText('Removed from Consulted.').waitFor();
  assert.deepEqual(await consulted.locator('.arci-chip .arci-person').allTextContents(), ['Sam Ortiz']);
  await (await rows.count() ? rows.first() : consulted).screenshot({ path: `${out}/people-pills-removed.png` });
  await drawer.screenshot({ path: `${out}/people-pills-drawer.png` });

  // With no pointer to hover with, as on a phone, the x is always there.
  const touch = await browser.newContext({ viewport: { width: 1280, height: 860 }, hasTouch: true, isMobile: true });
  const phone = await touch.newPage();
  phone.on('pageerror', (e) => errors.push(e.message));
  await phone.goto(`${process.env.YOKE_MOCK_URL}?members=3&signedin=1&silent=1&update=none`);
  await phone.locator('html[data-mock-ready]').waitFor();
  assert.equal(await phone.evaluate(() => matchMedia('(hover: none)').matches), true, 'the touch page has no hover');
  await phone.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  await phone.locator('.board-view .card:not(.epic-card)').first().click();
  const phoneInput = phone.locator('.drawer').getByRole('combobox', { name: 'Consulted', exact: true });
  await phoneInput.click();
  await phone.locator('.drawer').getByRole('listbox', { name: 'Consulted suggestions' }).getByRole('option', { name: 'Bo Chen', exact: true }).click();
  const phoneX = phone.locator('.drawer .arci-consulted .arci-chip .arci-remove').first();
  await phoneX.waitFor();
  await phone.evaluate(() => (document.activeElement instanceof HTMLElement) && document.activeElement.blur());
  assert.equal(await phoneX.evaluate((el) => el.closest('.arci-chip').contains(document.activeElement)), false, 'nothing in the pill has focus');
  assert.equal(await phoneX.evaluate((el) => getComputedStyle(el).opacity), '1', 'the x shows without hover');
  await touch.close();
  assert.deepEqual(errors, []);
  console.log('people pills: OK', { out });
} finally {
  await browser.close();
}
