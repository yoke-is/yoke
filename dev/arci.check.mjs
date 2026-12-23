// Headless check: a chat reply with [A], [R], [C] and [I] shows four coloured letter squares.
//   python3 scripts/check-ui.py -- node dev/arci.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { openReplies } from './threadFixture.mjs';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?arci&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  const reply = (await openReplies(page, 'owns the voice composer')).locator('.msg', { hasText: 'owns the voice composer' }).last();
  await reply.waitFor();
  const pills = await reply.locator('.arci').evaluateAll((els) => els.map((e) => [e.textContent, e.title, getComputedStyle(e).backgroundColor]));
  console.log(pills);
  assert.deepEqual(pills.map(([l, t]) => [l, t]), [['A', 'Accountable'], ['R', 'Responsible'], ['C', 'Consulted'], ['I', 'Informed']]);
  assert.equal(new Set(pills.map(([, , bg]) => bg)).size, 4, 'four different colours');
  await reply.scrollIntoViewIfNeeded();
  await reply.screenshot({ path: `${out}/arci-reply.png` });
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
