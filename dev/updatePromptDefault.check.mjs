// Headless check: a fresh mock load offers no update, so nothing covers the agents panel's
// first row; `?update=ready` still brings the prompt up.
//   python3 scripts/check-ui.py -- node dev/updatePromptDefault.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto(process.env.YOKE_MOCK_URL);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const first = page.locator('aside.panel .agent').first();
  await first.waitFor();
  // The mock's launch check answers a second after load: wait past it.
  await page.waitForTimeout(2500);
  assert.equal(await page.locator('.update-prompt').count(), 0, 'a fresh load opened the update prompt');
  // Whatever is drawn at the first row's middle belongs to that row.
  const own = await first.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!hit && el.contains(hit);
  });
  assert.ok(own, 'something covers the agents panel first row');
  await page.locator('aside.panel').screenshot({ path: `${out}/panel-fresh-load.png` });

  await page.goto(`${process.env.YOKE_MOCK_URL}?update=ready`);
  await page.locator('.update-prompt').waitFor({ timeout: 5000 });
  await page.screenshot({ path: `${out}/update-ready.png` });

  assert.deepEqual(errors, []);
  console.log('update prompt default: OK');
} finally {
  await browser.close();
}
