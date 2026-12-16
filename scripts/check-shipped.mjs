// Shipped in the dev mock: the loading tile, the grid of three sample products, one's side panel
// with Go to, its Private | Public switch and the question before it goes public, and the empty
// state, at 1440 and 1000 px.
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
    const pressed = () => page.locator('.shipped-tile .shipped-visibility button[aria-pressed="true"]').allTextContents();
    assert.deepEqual(await pressed(), ['Private', 'Public', 'Private']);
    const paused = page.locator('.shipped-tile', {hasText: 'Log viewer'}).locator('.shipped-visibility button');
    assert.deepEqual([await paused.first().isDisabled(), await paused.last().isDisabled()], [true, true]);
    await page.screenshot({path: `${out}/1-grid-${width}.png`});

    // Nothing sticks out of its tile or the panel, whatever it shows.
    const fits = async (what) => assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.shipped-tile, .side-panel[data-panel="shipped"]')].flatMap((box) => {
      const b = box.getBoundingClientRect();
      return [...box.querySelectorAll('button, p, .shipped-visibility, .ask-public')].filter((el) => { const r = el.getBoundingClientRect(); return r.width && (r.right > b.right + 1 || r.left < b.left - 1); }).map((el) => el.textContent);
    })), [], `${what} at ${width} px`);
    await fits('the grid');
    const metrics = page.locator('.shipped-tile', {hasText: 'Metrics dashboard'});
    await metrics.getByRole('button', {name: 'Public'}).click();
    await metrics.locator('.ask-public').waitFor();
    assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Cancel');
    await fits('the question on a tile');
    await page.screenshot({path: `${out}/2-ask-tile-${width}.png`});
    await metrics.getByRole('button', {name: 'Cancel'}).click();
    // The second click of a double-click lands on the question, never on its answer.
    await metrics.getByRole('button', {name: 'Public'}).dblclick();
    await metrics.getByRole('button', {name: 'Cancel'}).click();
    assert.deepEqual(await pressed(), ['Private', 'Public', 'Private']);

    await page.locator('.shipped-open').first().click();
    const panel = page.locator('.side-panel[data-panel="shipped"]');
    await panel.waitFor();
    assert.equal(await panel.locator('.shipped-access').textContent(), 'Signed-in project members');
    await panel.locator('.shipped-go').click();
    await page.screenshot({path: `${out}/3-panel-${width}.png`});
    await panel.getByRole('button', {name: 'Public'}).click();
    await fits('the question in the panel');
    await page.screenshot({path: `${out}/4-ask-panel-${width}.png`});
    await panel.getByRole('button', {name: 'Cancel'}).click();
    await panel.getByRole('button', {name: 'Public'}).dblclick();
    await panel.getByRole('button', {name: 'Make public'}).click();
    await page.waitForFunction(() => document.querySelector('.side-panel .shipped-access').textContent === 'Anyone with the link');
    assert.deepEqual(await pressed(), ['Public', 'Public', 'Private']);
    await panel.locator('.shipped-go').click();
    assert.deepEqual(await page.evaluate(() => window.__opened), ['as the host: metrics', 'https://ydp-metrics.yoke-is.workers.dev']);
    await page.screenshot({path: `${out}/5-public-${width}.png`});
    await panel.getByRole('button', {name: 'Private'}).click();
    await page.waitForFunction(() => document.querySelector('.side-panel .shipped-access').textContent === 'Signed-in project members');
    await page.locator('.shipped-open').last().click();
    await page.waitForFunction(() => document.querySelector('.side-panel .shipped-hint').textContent === 'Deploy again to change this');
    await page.screenshot({path: `${out}/6-paused-${width}.png`});
    await page.close();
  }

  const empty = await open('&shipped=none', 1440);
  await empty.locator('.shipped-note').waitFor();
  assert.equal(await empty.locator('.shipped-note').textContent(), 'Nothing shipped yet. Deploy puts it out.');
  await empty.screenshot({path: `${out}/7-empty.png`});
  console.log('shipped: loading, grid, panel, switch with its question, and empty state checked');
} finally { await browser.close(); }
