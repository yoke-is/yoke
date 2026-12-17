// Headless check of the limit banner's agent list: which agents on the near-full account switch
// in place, which a new agent replaces, and which stay and why.
//   python3 scripts/check-ui.py -- node dev/limitAgents.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const open = async (query) => {
    await page.goto(`${process.env.YOKE_MOCK_URL}?${query}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.limit-chip').click();
    await page.locator('#limit-details').waitFor();
  };
  const lines = () => page.locator('.limit-agents li').allTextContents();

  await open('accounts&limit=93');
  await page.screenshot({ path: `${out}/1-usage-agents${tag}.png` });
  if (!tag || tag === '-after') {
    assert.deepEqual(await lines(), [
      'A new agent takes over their tickets: app.',
      'Stay: the Concierge, reviewer (someone else’s), ops (someone else’s), guest (someone else’s).',
    ]);
    await open('accounts&limit=93&solo');
    assert.equal(await page.locator('.limit-agents').count(), 0, 'no list without somewhere to move');
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
