// Headless check of the usage-limit notices: a move that worked is a blue notice, a failed
// handover beside it stays red, and "Settings → Usage limits" in the paused banner opens that
// section and keeps it in view while the ones above load. In Chromium and WebKit, in the light and dark themes, with shots of each.
//   python3 scripts/check-ui.py -- node dev/moveNotice.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
// Found and read in one step: a redraw between the two would leave an element off the page, which has no colour.
const background = async (page, selector) => (await page.waitForFunction((s) => {
  const el = document.querySelector(s);
  return el && getComputedStyle(el).backgroundColor;
}, selector)).jsonValue();
// Each theme's --info-wash and --bad-wash, from src/theme.css.
const COLOURS = {
  light: { blue: 'rgb(232, 240, 251)', red: 'rgb(251, 237, 235)' },
  dark: { blue: 'rgb(28, 42, 61)', red: 'rgb(59, 33, 30)' },
};

for (const engine of [chromium, webkit]) {
  const name = engine.name();
  const browser = await engine.launch({ headless: true, ...(engine === chromium && process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  try {
    for (const [colorScheme, { blue, red }] of Object.entries(COLOURS)) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      const open = async (query) => {
        await page.goto(`${process.env.YOKE_MOCK_URL}?${query}`);
        await page.locator(`html[data-mock-ready][data-theme="${colorScheme}"]`).waitFor({ state: 'attached' });
        await page.locator('.limit-bar').waitFor();
      };
      // The banner redraws while the page loads, which can replace it under the picture: take it again.
      const shot = async (what) => {
        const path = `${out}/${what}-${name}-${colorScheme}${tag}.png`;
        for (let left = 4; ; left--) {
          try { return await page.locator('.limit-bar').screenshot({ path, animations: 'disabled' }); } catch (e) { if (!left || !/not attached/.test(e.message)) throw e; }
        }
      };

      await open('accounts&moved');
      await page.locator('.limit-moved').waitFor();
      assert.equal(await background(page, '.limit-moved'), blue, `${name} ${colorScheme}: a move that worked is blue`);
      await shot('moved');

      await open('accounts&moved=handoff');
      await page.locator('.limit-problem').waitFor();
      assert.equal(await background(page, '.limit-moved'), blue, `${name} ${colorScheme}: the move stays blue beside a failure`);
      assert.equal(await background(page, '.limit-bar'), red, `${name} ${colorScheme}: the failure stays red`);
      await shot('moved-handoff');

      await open('accounts&limitpause');
      const link = page.locator('.limit-bar a.settings-link', { hasText: 'Settings → Usage limits' });
      await link.waitFor();
      await shot('paused-link');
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
      // Once the person scrolls away, a section above that grows doesn't pull them back.
      const top = () => page.locator('#settings-usage-limits').evaluate((el) => el.getBoundingClientRect().top);
      await page.mouse.move(800, 400);
      await page.mouse.wheel(0, -20_000);
      await page.waitForFunction(() => document.getElementById('settings-usage-limits').getBoundingClientRect().top > 3 * window.innerHeight);
      await page.locator('.settings-content > section').first().evaluate((el) => { el.style.paddingBottom = '300px'; });
      await page.waitForTimeout(500);
      assert.ok(await top() > 3 * 800, `${name} ${colorScheme}: Settings jumped back to Usage limits after a scroll away`);
      assert.deepEqual(errors, []);
      await page.close();
    }
    console.log(`${name}: blue move, red failure, Settings link opens Usage limits (light and dark)`);
  } finally {
    await browser.close();
  }
}
