// Headless check of Settings' search box: it sits above the section list, ⌘F reaches it, a query
// finds settings across sections, choosing one scrolls to it and marks it, and clearing it brings
// the section list back.
//   python3 scripts/check-ui.py -- node dev/settingsSearch.check.mjs [OUT_DIR]
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? null;
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(process.env.YOKE_MOCK_URL);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'settings' }));
  const nav = page.locator('nav.settings-nav');
  const search = nav.locator('input.settings-search');
  const sectionButtons = nav.locator('.settings-nav-list > button:not(.settings-result)');
  await sectionButtons.first().waitFor();
  const sections = await sectionButtons.count();

  // Above the section list, whose first entry is Autonomy.
  const order = await page.evaluate(() => {
    const box = document.querySelector('.settings-search').getBoundingClientRect();
    const first = document.querySelector('.settings-nav-list > button');
    return { searchAbove: box.bottom <= first.getBoundingClientRect().top + 0.5, first: first.textContent };
  });
  assert.deepEqual(order, { searchAbove: true, first: 'Autonomy' });

  // ⌘F from anywhere in Settings puts the keyboard in the box.
  await page.locator('.settings-content h2').first().click();
  await page.keyboard.press('Meta+f');
  assert.equal(await search.evaluate((el) => el === document.activeElement), true, '⌘F focuses the search box');

  // A query finds a setting in another section, by its label or its help text.
  await page.keyboard.type('google');
  const results = nav.locator('.settings-result');
  assert.deepEqual(await results.evaluateAll((bs) => bs.map((b) => b.innerText.replace(/\n/g, ' / '))), ['Use Google natural voice / Read aloud']);
  await search.fill('merging');
  assert.deepEqual(await results.evaluateAll((bs) => bs.map((b) => b.innerText.replace(/\n/g, ' / '))), ['Ask before merging at / Autonomy']);
  await search.fill('google');
  if (out) await page.screenshot({ path: `${out}/settings-search-results.png` });

  // Choosing it scrolls to the setting in its section and marks it a moment.
  await results.first().click();
  const chosen = await page.evaluate(() => {
    const el = document.querySelector('.settings-found');
    const r = el?.getBoundingClientRect();
    return { found: el?.textContent?.includes('Use Google natural voice') ?? false, inView: !!r && r.top >= 0 && r.bottom <= innerHeight, current: document.querySelector('.settings-nav-list [aria-current]')?.textContent ?? null };
  });
  if (out) await page.screenshot({ path: `${out}/settings-search-found.png` });
  assert.deepEqual(chosen, { found: true, inView: true, current: null }, 'while results show, no section button is drawn to mark');
  await page.waitForFunction(() => !document.querySelector('.settings-found'), null, { timeout: 5000 });

  // Nothing matches: say so.
  await search.fill('zzqx');
  assert.equal(await nav.locator('.settings-no-match').textContent(), 'No setting matches.');

  // Clearing it (Escape) restores the full section list.
  await search.press('Escape');
  assert.equal(await search.inputValue(), '');
  assert.equal(await sectionButtons.count(), sections);
  assert.equal(await page.locator('section.settings').count(), 1, 'Escape in the box clears it without leaving Settings');
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
console.log('settings search check passed');
