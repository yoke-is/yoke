// Headless check of the composer's "Goes to" line: it names the agent a draft spoken to by name
// will reach, and stays hidden while the draft goes to the Concierge.
//   python3 scripts/check-ui.py -- node dev/composerRecipient.check.mjs OUT_DIR
// Run by hand, like the other dev/*.check.mjs; it is not part of npm test.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
  const box = page.locator('.composer-wrap .vc-text');
  const to = page.locator('.composer-wrap .composer-to');
  await box.fill('app, can you rerun CI?');
  await to.waitFor({ state: 'visible' });
  assert.equal(await to.textContent(), 'Goes to app', 'the mock project has an agent named app');
  await page.locator('.composer-wrap').screenshot({ path: `${out}/composer-goes-to.png` });
  await box.fill('ask app how the build is going');
  await to.waitFor({ state: 'hidden' });
  await page.locator('.composer-wrap').screenshot({ path: `${out}/composer-concierge.png` });
  assert.deepEqual(errors, []);
  console.log('ok: the composer says "Goes to app" for a draft spoken to an agent by name, and nothing for the Concierge');
} finally {
  await browser.close();
}
