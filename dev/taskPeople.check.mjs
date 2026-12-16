// python3 scripts/check-ui.py -- node dev/taskPeople.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
const errors = [];
async function openDrawer(page) {
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?members=3&relay=up&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  await page.locator('.board-view .card', { hasText: 'Ask for microphone access' }).locator('button.t').click();
  return page.locator('.drawer');
}
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const drawer = await openDrawer(page);
  const accountable = drawer.getByLabel('Accountable', { exact: true });
  await accountable.waitFor();
  assert.equal(await accountable.evaluate(el => el.tagName), 'INPUT', 'Accountable can be typed into');
  const responsible = drawer.getByRole('combobox', { name: 'Responsible' });
  const consulted = drawer.getByRole('combobox', { name: 'Consulted' });
  const option = (field, name) => drawer.getByRole('listbox', { name: `${field} suggestions` }).getByRole('option', { name, exact: true });
  const pick = async (field, query, name) => {
    await field.fill(query);
    await option(await field.getAttribute('aria-label'), name).click();
  };
  const remove = (name, field) => drawer.getByRole('button', { name: `Remove ${name} from ${field}` });
  const toast = text => page.locator('.board-toast').filter({ hasText: text }).waitFor();

  await accountable.fill('Pri');
  await option('Accountable', 'Priya Nair').waitFor();
  await accountable.press('ArrowDown');
  await accountable.press('Enter');
  await toast('Priya Nair is Accountable now.');
  await remove('Priya Nair', 'Accountable').click();
  await toast('Accountable is back to the default.');
  assert.equal(await accountable.evaluate(el => el === document.activeElement), true);
  await accountable.fill('pri');
  await page.evaluate(async () => (await import('/src/app.ts')).render());
  assert.equal(await accountable.getAttribute('aria-expanded'), 'true', 'redrawing the window preserves the match list');
  await option('Accountable', 'Priya Nair').click();

  await responsible.fill('sam');
  await responsible.press('Enter');
  await option('Responsible', 'Sam Ortiz').waitFor();
  await responsible.fill('Sam Ortiz');
  await responsible.press('Enter');
  await toast('Assigned to Sam Ortiz.');
  await remove('Sam Ortiz', 'Responsible').click();
  await toast('No one is assigned now.');
  assert.equal(await responsible.evaluate(el => el === document.activeElement), true);
  await pick(responsible, 'bo', 'Bo Chen');
  await toast('Assigned to Bo Chen.');

  await pick(consulted, 'sam', 'Sam Ortiz');
  await toast('Sam Ortiz is Consulted now.');
  await pick(consulted, 'bo', 'Bo Chen');
  await toast('Bo Chen is Consulted now.');
  await remove('Bo Chen', 'Consulted').click();
  await toast('Removed from Consulted.');
  assert.equal(await consulted.evaluate(el => el === document.activeElement), true);
  await consulted.fill('sam');
  assert.equal(await option('Consulted', 'Sam Ortiz').count(), 0);
  await consulted.fill('bo');
  await option('Consulted', 'Bo Chen').waitFor();
  await drawer.screenshot({ path: `${out}/task-people.png` });
  await consulted.press('Escape');
  assert.equal(await consulted.getAttribute('aria-expanded'), 'false');
  assert.equal(await drawer.isVisible(), true);
  await consulted.fill('pri');
  await consulted.blur();
  assert.equal(await consulted.getAttribute('aria-expanded'), 'false', 'leaving the input dismisses suggestions');

  const narrow = await browser.newPage({ viewport: { width: 760, height: 900 } });
  await narrow.addInitScript(() => localStorage.setItem('yoke.task-panel-width.main', '280'));
  const narrowDrawer = await openDrawer(narrow);
  const narrowAccountable = narrowDrawer.getByRole('combobox', { name: 'Accountable' });
  await narrowAccountable.fill('pri');
  const suggestions = narrowDrawer.getByRole('listbox', { name: 'Accountable suggestions' });
  await suggestions.getByRole('option', { name: 'Priya Nair' }).waitFor();
  const panelBox = await narrowDrawer.boundingBox();
  const listBox = await suggestions.boundingBox();
  assert.equal(panelBox.width, 280);
  assert.ok(listBox.x >= panelBox.x && listBox.x + listBox.width <= panelBox.x + panelBox.width,
    'suggestions fit inside the 280px task drawer');
  await narrowDrawer.screenshot({ path: `${out}/task-people-280.png` });
  assert.deepEqual(errors, []);
  console.log('task people: OK');
} finally {
  await browser.close();
}
