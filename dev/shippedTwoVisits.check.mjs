// Headless check: the Deploy tab's Shipped by person chart draws on a second visit in the same
// browser, which reopens the view it was last on.
//   python3 scripts/check-ui.py -- node dev/shippedTwoVisits.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const url = new URL(process.env.YOKE_MOCK_URL);
  for (const [k, v] of [['signedin', '1'], ['silent', '1'], ['update', 'none'], ['kwmode', 'off']]) url.searchParams.set(k, v);
  for (const visit of [1, 2]) {
    await page.goto(url.href);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(async () => (await import('/src/app.ts')).setView('deploy'));
    const chart = page.locator('.ship-graph').first();
    const failed = page.getByText("Couldn't read this project's tasks", { exact: false });
    await Promise.race([chart.waitFor(), failed.waitFor()]);
    await page.screenshot({ path: `${out}/${process.env.SHOT_TAG ?? 'after'}-visit-${visit}.png` });
    assert.equal(await failed.count(), 0, `visit ${visit}: the chart said it couldn't read the tasks`);
    assert.ok(await chart.isVisible(), `visit ${visit}: no chart`);
  }
  console.log('shippedTwoVisits: ok');
} finally {
  await browser.close();
}
