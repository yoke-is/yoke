// Headless look at Reply times, at the foot of the Agents panel: closed, then open, wide and narrow.
//   python3 scripts/check-ui.py -- node dev/replyTimes.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
// Not scrollIntoViewIfNeeded(): it waits for the element to hold still, and a poll can replace it meanwhile.
const intoView = (e) => e.scrollIntoView({ block: 'nearest' });
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(process.env.YOKE_MOCK_URL);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const section = page.locator('aside.panel .reply-times');
  const toggle = section.getByRole('button', { name: 'Reply times, last 24 hours' });
  await toggle.evaluate(intoView);
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await section.locator('table').count(), 0);
  await page.screenshot({ path: `${out}/reply-times-closed.png` });
  await toggle.click();
  await section.locator('table').waitFor();
  assert.deepEqual(await section.locator('tbody th').allTextContents(), ['Received', 'First reply', 'Picked up', 'Full answer']);
  for (const width of [1280, 1024]) {
    await page.setViewportSize({ width, height: 860 });
    await section.locator('tbody tr').last().evaluate(intoView);
    const fits = await section.evaluate((s) => s.scrollWidth <= s.clientWidth);
    assert.ok(fits, `the table is cut off at ${width}px`);
    const heights = await section.locator('tbody tr').evaluateAll((rows) => rows.map((r) => r.getBoundingClientRect().height));
    assert.ok(heights.every((h) => h < 26), `a row wraps at ${width}px: ${heights}`);
    await page.screenshot({ path: `${out}/reply-times-open-${width}.png` });
  }
  assert.deepEqual(errors, []);
  console.log('reply times: ok');
} finally {
  await browser.close();
}
