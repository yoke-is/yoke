import assert from 'node:assert/strict';
// Run: python3 scripts/check-ui.py -- node dev/boardAge.check.mjs
// In-progress cards end with "Last update …"; "Over 1 day" leaves only those quiet for a day.
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
const out = process.env.BOARD_SHOTS ?? mkdtempSync(join(tmpdir(), 'board-age-'));
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  const ages = page.locator('.lane-in_progress .card .card-age');
  await ages.first().waitFor();
  const texts = await ages.allTextContents();
  console.log({ ages: texts });
  assert(texts.length > 0 && texts.every(t => /^Last update \d+ (second|minute|hour|day)s? ago$/.test(t)));
  await page.screenshot({ path: `${out}/board-age-${process.env.SHOT_TAG ?? 'after'}.png` });
  const before = await page.locator('.lane-in_progress .card').count();
  await page.locator('button[name="filter-stale"]').click();
  await page.locator('.board-filter-menu .filter-item[data-value="day"]').click();
  const kept = await page.locator('.lane-in_progress .card .card-age').allTextContents();
  console.log({ before, kept });
  assert(kept.length > 0 && kept.length < before && kept.every(t => / days? ago$/.test(t)), 'Over 1 day keeps only cards quiet for a day or more');
  await page.screenshot({ path: `${out}/board-age-over-1-day.png` });
  // A guest's Board, from the tasks the host sent with each one's newest comment time: the same line and filter.
  const guest = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await guest.goto(`${process.env.YOKE_MOCK_URL}?mode=guest&signedin=1&silent=1&update=none`);
  await guest.locator('html[data-mock-ready]').waitFor();
  await guest.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  const guestAges = guest.locator('.lane-in_progress .card .card-age');
  await guestAges.first().waitFor();
  const guestTexts = await guestAges.allTextContents();
  console.log({ guestAges: guestTexts });
  assert(guestTexts.length > 0 && guestTexts.every(t => /^Last update \d+ (second|minute|hour|day)s? ago$/.test(t)));
  await guest.locator('button[name="filter-stale"]').waitFor();
  await guest.screenshot({ path: `${out}/board-age-guest-${process.env.SHOT_TAG ?? 'after'}.png` });
} finally { await browser.close(); }
