// Headless check of the usage-limit notices: a move that worked is a blue notice, a failed
// handover beside it stays red, and "Settings → Usage limits" in the paused banner opens that
// section. Shots in the light and dark colour schemes.
//   python3 scripts/check-ui.py -- node dev/moveNotice.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const background = (page, selector) => page.locator(selector).first().evaluate((el) => getComputedStyle(el).backgroundColor);
const BLUE = 'rgb(232, 240, 251)';
const RED = 'rgb(251, 237, 235)';
try {
  for (const colorScheme of ['light', 'dark']) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const open = async (query) => {
      await page.goto(`${process.env.YOKE_MOCK_URL}?${query}`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      await page.locator('.limit-bar').waitFor();
    };

    await open('accounts&moved');
    await page.locator('.limit-moved').waitFor();
    assert.equal(await background(page, '.limit-moved'), BLUE, 'a move that worked is blue');
    await page.locator('.limit-bar').screenshot({ path: `${out}/moved-${colorScheme}${tag}.png`, animations: 'disabled' });

    await open('accounts&moved=handoff');
    await page.locator('.limit-problem').waitFor();
    assert.equal(await background(page, '.limit-moved'), BLUE, 'the move stays blue beside a failure');
    assert.equal(await background(page, '.limit-bar'), RED, 'the failure stays red');
    await page.locator('.limit-bar').screenshot({ path: `${out}/moved-handoff-${colorScheme}${tag}.png`, animations: 'disabled' });

    await open('accounts&limitpause');
    const link = page.locator('.limit-bar a.settings-link', { hasText: 'Settings → Usage limits' });
    await link.waitFor();
    await page.locator('.limit-bar').screenshot({ path: `${out}/paused-link-${colorScheme}${tag}.png`, animations: 'disabled' });
    // From the keyboard: focus the link and press Enter.
    await link.focus();
    await page.keyboard.press('Enter');
    await page.locator('.settings').waitFor();
    await page.waitForFunction(() => {
      const target = document.getElementById('settings-usage-limits');
      if (!target) return false;
      const box = target.getBoundingClientRect();
      return box.top >= 0 && box.top < window.innerHeight;
    }, null, { timeout: 10_000 });
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('move notice: blue move, red failure, Settings link opens Usage limits (light and dark)');
} finally {
  await browser.close();
}
