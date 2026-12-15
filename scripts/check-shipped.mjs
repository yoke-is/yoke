// Shipped in the dev mock: the loading tile, the grid of three sample products, one's side panel
// with Go to, and the empty state, at 1440 and 1000 px.
// Run: python3 scripts/check-ui.py -- node scripts/check-shipped.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
if (!process.env.YOKE_MOCK_URL || !process.argv[2]) throw Error('Set YOKE_MOCK_URL and pass a screenshot folder');
const out = process.argv[2];
const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {})});
const open = async (query, width) => {
  const page = await browser.newPage({viewport: {width, height: 860}});
  await page.goto(process.env.YOKE_MOCK_URL + '?silent=1&update=none' + query);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.evaluate(async () => (await import('/src/app.ts')).setView('shipped'));
  await page.locator('main.shipped').waitFor();
  return page;
};
try {
  const slow = await open('&shipped=slow', 1440);
  await slow.locator('.shipped-tile.loading').waitFor();
  await slow.screenshot({path: `${out}/0-loading.png`});
  await slow.locator('.shipped-tile:not(.loading)').first().waitFor({timeout: 10000});
  await slow.close();

  for (const width of [1440, 1000]) {
    const page = await open('', width);
    await page.locator('.shipped-tile img.shipped-thumb').nth(2).waitFor();
    const names = await page.locator('.shipped-tile strong').allTextContents();
    assert.deepEqual(names, ['Metrics dashboard', 'Beta signup form', 'Log viewer']);
    assert.deepEqual(await page.locator('.shipped-state').allTextContents(), ['Live', 'Live', 'Paused']);
    const priv = page.locator('.shipped-visibility button', {hasText: 'Private'}).first();
    assert.equal(await priv.isDisabled(), true);
    assert.equal(await priv.getAttribute('title'), 'Private coming soon');
    await page.screenshot({path: `${out}/1-grid-${width}.png`});
    await page.locator('.shipped-open').first().click();
    const panel = page.locator('.side-panel[data-panel="shipped"]');
    await panel.waitFor();
    assert.match(await panel.textContent(), /Private coming soon/);
    await panel.locator('.shipped-go').click();
    const opened = await page.evaluate(() => window.__opened);
    assert.deepEqual(opened, ['https://ydp-metrics.yoke-is.workers.dev']);
    await page.screenshot({path: `${out}/2-panel-${width}.png`});
    await page.close();
  }

  const empty = await open('&shipped=none', 1440);
  await empty.locator('.shipped-note').waitFor();
  assert.equal(await empty.locator('.shipped-note').textContent(), 'Nothing shipped yet. Deploy puts it out.');
  await empty.screenshot({path: `${out}/3-empty.png`});
  console.log('shipped: loading, grid, panel and empty state checked');
} finally { await browser.close(); }
