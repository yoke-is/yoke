// Headless check: an agent's reply that names pull requests by bare number (#1062), in bold and in
// list items, shows each as a pill that opens it; a two-digit step number stays text.
//   python3 scripts/check-ui.py -- node dev/barePrPills.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { openReplies } from './threadFixture.mjs';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&bareprs`);
  await page.locator('html[data-mock-ready]').waitFor();
  const reply = (await openReplies(page, 'Both need a merge with main')).locator('.msg', { hasText: 'Both need a merge with main' }).last();
  await reply.waitFor();
  await page.waitForTimeout(800);
  const pills = await reply.locator('.pr-pill').evaluateAll((els) => els.map((el) => ({
    label: el.querySelector('.pr-label')?.textContent,
    href: el.dataset.href,
    bold: !!el.closest('strong'),
    item: !!el.closest('li'),
  })));
  console.log({ pills });
  await reply.scrollIntoViewIfNeeded();
  await reply.screenshot({ path: `${out}/bare-pr-pills${tag}.png` });
  assert.deepEqual(pills, [
    { label: '#1062', href: 'https://github.com/yoke-is/yoke/pull/1062', bold: true, item: true },
    { label: '#1247', href: 'https://github.com/yoke-is/yoke/pull/1247', bold: true, item: true },
  ]);
  assert.match(await reply.innerText(), /Step #12 of the plan/);
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
