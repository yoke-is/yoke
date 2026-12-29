// Headless check of Add agents → model and effort: offered per runtime, sent with the hire,
// remembered for the project's next agent, and shown in the agent's row.
//   python3 scripts/check-ui.py -- node dev/modelChoice.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import { agentRow } from './agentRow.mjs';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(process.env.YOKE_MOCK_URL);
  await page.locator('html[data-mock-ready]').waitFor();

  const appRow = agentRow(page, 'app', '.agents li.agent:not(.remote-cook, .remote-mac)');
  await appRow.waitFor();
  // A closed row shows only the role; opening it (its caret) adds the model.
  assert.equal(await appRow.locator('.role').textContent(), 'eng');
  await appRow.locator('button.caret[aria-expanded="false"]').click();
  await appRow.locator('button.caret[aria-expanded="true"]').waitFor();
  assert.equal(await appRow.locator('.role').textContent(), 'eng · Opus, high effort');
  await page.locator('aside.panel').screenshot({ path: `${out}/1-row-model.png` });

  const openAdd = async () => {
    await page.locator('.panel-add-agent').click();
    const dialog = page.getByRole('dialog', { name: 'Connect your Claude Code or Codex subscription' });
    await dialog.locator('.where-here').click();
    return dialog;
  };
  let dialog = await openAdd();
  await dialog.locator('.type-tile', { hasText: 'Claude' }).first().click();
  const model = dialog.getByLabel('Model', { exact: true });
  const effort = dialog.getByLabel('Effort', { exact: true });
  await model.locator('option[value="opus"]').waitFor({ state: 'attached' });
  assert.deepEqual(await model.locator('option').allTextContents(), ['Default', 'Fable', 'Opus', 'Sonnet']);
  assert.equal(await model.inputValue(), '', 'a first agent starts on the runtime default');
  await page.screenshot({ path: `${out}/2-add-claude-default.png` });

  await dialog.locator('.type-tile', { hasText: 'Codex' }).click();
  await model.locator('option[value="sol"]').waitFor({ state: 'attached' });
  assert.deepEqual(await model.locator('option').allTextContents(), ['Default', 'Sol', 'Luna', 'Astra']);
  await model.selectOption('sol');
  await effort.selectOption('xhigh');
  await page.screenshot({ path: `${out}/3-add-codex-picked.png` });
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await dialog.locator('.hire-status', { hasText: '(Sol, extra high effort)' }).waitFor();
  await page.screenshot({ path: `${out}/4-added.png` });

  // The project's next Codex agent starts on the same choice.
  await dialog.locator('.type-tile', { hasText: 'Claude' }).first().click();
  await dialog.locator('.type-tile', { hasText: 'Codex' }).click();
  await model.locator('option[value="sol"]').waitFor({ state: 'attached' });
  await page.waitForFunction(() => document.querySelector('select[name=model]')?.value === 'sol');
  assert.equal(await effort.inputValue(), 'xhigh');
  await page.screenshot({ path: `${out}/5-remembered.png` });

  assert.deepEqual(errors, []);
  console.log('model choice check: ok');
} finally {
  await browser.close();
}
