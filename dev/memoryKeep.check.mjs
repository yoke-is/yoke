// Headless check of Keep and of Memory's first read after Yoke opens: a find is saved only when
// Keep is pressed and then shows once, as saved; saved memories read before show at once, and can't
// be edited or kept over until they are read again.
//   python3 scripts/check-ui.py -- node dev/memoryKeep.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const open = async (width, query = '') => {
  const page = await browser.newPage({ viewport: { width, height: 820 }, deviceScaleFactor: 2 });
  await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&silent=1&update=none${query}`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('nav.side button.add').filter({ hasText: /^Memory$/ }).click();
  return page;
};
try {
  for (const width of [760, 1280]) {
    const page = await open(width);
    const keep = page.locator('.mem-keep:enabled');
    await keep.first().waitFor();
    const row = page.locator('.mem-timeline .mem-row').filter({ has: keep }).first();
    const words = await row.locator('.mem-history-select').innerText();
    const id = await row.getAttribute('data-id');
    await row.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${out}/keep-${width}.png` });
    const shown = page.locator('.mem-timeline .mem-row').filter({ hasText: words });
    assert.equal(await shown.count(), 1);
    await row.locator('.mem-keep').click();
    await page.locator('.mem-row.saved').filter({ hasText: words }).waitFor();
    assert.equal(await page.locator(`[data-id="${id}"]`).count(), 0, 'the find shows once, as saved');
    await page.locator('.mem-row.saved').filter({ hasText: words }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${out}/kept-${width}.png` });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.close();
  }
  const page = await open(1280, '&slowmemories');
  const began = Date.now();
  await page.locator('.mem-row.saved').first().waitFor();
  const took = Date.now() - began;
  assert.ok(took < 3000, `what was last read took ${took} ms`);
  await page.getByText('These are from the last time Yoke read them.').waitFor();
  assert.equal(await page.locator('.mem-delete:enabled, .mem-edit-open:enabled, .mem-keep:enabled').count(), 0);
  await page.screenshot({ path: `${out}/at-once.png` });
  await page.locator('.mem-delete:enabled').first().waitFor({ timeout: 40_000 });
  assert.equal(await page.getByText('These are from the last time Yoke read them.').count(), 0);
  console.log(`ok: Keep saves one find, and earlier memories show in ${took} ms of a 20 s read`);
} finally {
  await browser.close();
}
