// Headless check that Add agents opens on where the agents run: "On this Mac" goes on to the kinds
// of agent, and "+ Add a worker Mac" opens Settings' Macs with the worker setup showing.
//   python3 scripts/check-ui.py -- node dev/addAgentsWhere.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(process.env.YOKE_MOCK_URL);
  await page.locator('html[data-mock-ready]').waitFor();

  await page.locator('.bar-act', { hasText: 'Add agents' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add agents' });
  const boxes = dialog.locator('.add-where .where-box');
  await boxes.first().waitFor();
  assert.deepEqual(await boxes.allTextContents(), ['On this Mac', '+ Add a worker Mac']);
  assert.equal(await dialog.locator('.type-tile').count(), 0, 'no kinds of agent before a place is chosen');
  const styles = await boxes.evaluateAll((els) => els.map((e) => getComputedStyle(e).borderTopStyle));
  assert.deepEqual(styles, ['solid', 'dotted']);
  await page.screenshot({ path: `${out}/1-where.png` });

  await dialog.locator('.where-here').click();
  await dialog.locator('.agent-types .type-tile').first().waitFor();
  assert.equal(await dialog.locator('.add-where').count(), 0);
  await page.screenshot({ path: `${out}/2-on-this-mac.png` });

  await page.keyboard.press('Escape');
  await page.locator('.bar-act', { hasText: 'Add agents' }).click();
  await dialog.locator('.where-worker').click();
  await dialog.waitFor({ state: 'detached' });
  const setup = page.getByRole('region', { name: 'Set up a worker Mac' });
  await setup.waitFor();
  assert.equal(await page.locator('#mac-setup').isVisible(), true);
  assert.equal(await page.getByRole('button', { name: 'Add a Mac' }).getAttribute('aria-expanded'), 'true');
  await page.screenshot({ path: `${out}/3-worker-mac.png` });
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
