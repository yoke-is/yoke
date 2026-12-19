// Headless check: Keep improving is Settings' first section, above Autonomy, for the project open
// behind Settings, and the agents panel no longer has the switch.
//   python3 scripts/check-ui.py -- node dev/keepImprovingSettings.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.locator('aside.panel').first().waitFor();
  await page.locator('aside.panel').first().screenshot({ path: `${out}/keep-improving${tag}-panel.png` });
  const inPanel = await page.locator('aside.panel label', { hasText: 'Keep improving this project' }).count();

  await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'settings' }));
  await page.locator('.settings-content > section h2', { hasText: 'Autonomy' }).waitFor();
  await page.waitForTimeout(300);
  const headings = await page.locator('.settings-content > section h2').allTextContents();
  await page.locator('.settings').screenshot({ path: `${out}/keep-improving${tag}-settings.png` });
  console.log(JSON.stringify({ inPanel, headings: headings.slice(0, 3) }));

  assert.equal(inPanel, 0, 'the agents panel has no Keep improving switch');
  assert.deepEqual(headings.slice(0, 2), ['Keep improving', 'Autonomy'], 'Keep improving comes first, above Autonomy');
  assert.equal(await page.locator('.keep-improving-settings label', { hasText: 'Keep improving this project' }).count(), 1);
  assert.equal(await page.locator('nav[aria-label="Settings sections"] button').first().textContent(), 'Keep improving');
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
