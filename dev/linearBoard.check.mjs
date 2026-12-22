// Run with: python3 scripts/check-ui.py -- node dev/linearBoard.check.mjs OUT_DIR
// Nothing in the app connects a project to Linear. A Board connected earlier still says so, and
// Manage Linear takes it back to Beads, after which nothing names Linear.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Start this check with check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });
const shot = (name) => join(output, `${name}${process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : ''}.png`);

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, locale: 'en-US' });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const view = (name) => page.evaluate(async (name) => (await import('/src/app.ts')).setView(name), name);
  const bar = page.locator('.board-tracker');
  const buttons = () => bar.getByRole('button').allInnerTexts();

  await view('board');
  await bar.waitFor();
  await page.locator('.window').screenshot({ path: shot('beads-board') });
  assert.deepEqual(await buttons(), ['GitHub sync'], 'a Beads Board');

  // The state a project connected by an earlier version is in.
  await page.evaluate(async () => {
    const { call, state, refreshProject, render } = await import('/src/app.ts');
    const p = state.projects.find((q) => q.id === state.selected);
    p.task_tracker = await call('change_task_tracker', { id: p.id, selection: { key: 'k', destination: {} } });
    render();
    await refreshProject(p.id);
  });
  await bar.getByText('Tasks in Linear').waitFor();
  assert.deepEqual(await buttons(), ['Manage Linear', 'Linear sync'], 'a Linear Board');
  await bar.getByRole('button', { name: 'Manage Linear' }).focus();
  await page.keyboard.press('Enter');
  const dialog = page.locator('.dialog:has(.linear-form)');
  const back = dialog.getByRole('button', { name: 'Switch back to Beads' });
  await back.waitFor();
  assert.equal(await dialog.locator('.dialog-x').evaluate((el) => el === document.activeElement), true, 'the dialog starts on its close button');
  assert.equal(await dialog.locator('input, select').count(), 0, 'no key or team to fill in');
  await dialog.screenshot({ path: shot('manage-linear') });
  await page.keyboard.press('Enter');
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual(await buttons(), ['Manage Linear', 'Linear sync'], 'a second Enter closes the dialog and switches nothing');
  await bar.getByRole('button', { name: 'Manage Linear' }).click();
  await back.click();
  await dialog.waitFor({ state: 'detached' });
  await bar.getByText('Tasks in Beads').waitFor();
  assert.deepEqual(await buttons(), ['GitHub sync'], 'back on Beads');
  assert.doesNotMatch(await bar.innerText(), /Linear/);

  assert.deepEqual(errors, []);
  console.log('linear board check: ok');
} finally {
  await browser.close();
}
