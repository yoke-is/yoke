// Headless check: a guest's Agents panel puts the guest's own row at the top, above the host's
// agents and anyone else's, even while none of the guest's agents is in the project.
//   python3 scripts/check-ui.py -- node dev/agentsOwnRowFirst.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?mode=guest`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const prompt = page.locator('.update-prompt');
  if (await prompt.count()) await prompt.locator('button').first().click();
  const panel = page.locator('aside.panel');
  await panel.locator('.owner-head').first().waitFor({ timeout: 15000 });
  await page.waitForTimeout(800);
  await panel.screenshot({ path: `${out}/agents-own-row-first-${tag}.png` });
  const heads = await panel.locator('ul.agents > .owner-head .owner-name').allTextContents();
  console.log({ heads });
  assert.equal(heads[0], 'You', "the guest's own row comes first");
  assert.ok(heads.includes('DROdio'), "the owner's agents keep their own row");
  assert.deepEqual(errors, []);
  console.log('agentsOwnRowFirst: ok');
} finally {
  await browser.close();
}
