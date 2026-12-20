// Headless check of Add agents → CLAUDE.md pointer: offered for a Claude agent in a project whose
// folder has only AGENTS.md, written on press, then shown with Undo in the project's chat.
//   python3 scripts/check-ui.py -- node dev/claudePointer.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(process.env.YOKE_MOCK_URL);
  await page.locator('html[data-mock-ready]').waitFor();

  await page.locator('.bar-act', { hasText: 'Add agents' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add agents' });
  await dialog.locator('.where-here').click();
  await dialog.locator('.type-tile', { hasText: 'Codex' }).click();
  await dialog.locator('form.hire').waitFor();
  assert.equal(await dialog.locator('.claude-pointer').count(), 0, 'Codex reads AGENTS.md itself');

  await dialog.locator('.type-tile', { hasText: 'Claude' }).first().click();
  const point = dialog.getByRole('button', { name: 'Point CLAUDE.md at AGENTS.md' });
  await point.waitFor();
  await page.screenshot({ path: `${out}/1-offer.png` });

  await point.click();
  await dialog.locator('.claude-pointer', { hasText: 'Wrote CLAUDE.md with one line' }).waitFor();
  await page.screenshot({ path: `${out}/2-written.png` });

  await page.keyboard.press('Escape');
  const line = page.locator('.team-line');
  await line.filter({ hasText: '@AGENTS.md' }).waitFor();
  assert.match(await line.textContent(), /Undo deletes that CLAUDE\.md/);
  await page.screenshot({ path: `${out}/3-undo-in-chat.png` });

  await line.getByRole('button', { name: 'Undo', exact: true }).click();
  await line.waitFor({ state: 'detached' });
  await page.locator('.bar-act', { hasText: 'Add agents' }).click();
  await dialog.locator('.where-here').click();
  await dialog.locator('.type-tile', { hasText: 'Claude' }).first().click();
  await point.waitFor();

  assert.deepEqual(errors, []);
  console.log('claude pointer check: ok');
} finally {
  await browser.close();
}
