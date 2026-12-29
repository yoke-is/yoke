// Headless check of the banners' close controls: the usage warning at its limit closes and stays
// closed after a reload, and a closed paused-agents warning keeps its Move paused agents button.
//   python3 scripts/check-ui.py -- node dev/bannerClose.check.mjs OUT_DIR   (ENGINE=webkit for WebKit)
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = process.env.ENGINE === 'webkit' ? await webkit.launch({ headless: true })
  : await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  // The mock's limits reset two hours after each load, and a new reset time shows a closed warning again.
  await page.clock.setFixedTime(new Date());
  const errors = [];
  // WebKit reports the mock's own data poll as an error when a reload cuts it off.
  page.on('pageerror', (e) => { if (!/beads\.local\.json.*access control/.test(e.message)) errors.push(e.message); });
  const open = async (query) => {
    await page.goto(`${process.env.YOKE_MOCK_URL}?${query}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.limit-bar').waitFor();
  };
  const top = { clip: { x: 0, y: 0, width: 1280, height: 120 } };

  await open('accounts&limit=100');
  await page.screenshot({ path: `${out}/1-usage-at-limit${tag}.png`, ...top });
  if (!tag || tag === '-after') {
    await page.getByRole('button', { name: 'Close usage warning' }).click();
    assert.equal(await page.locator('.limit-bar').count(), 0, 'the closed usage warning is gone');
    await page.reload();
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    // Long enough for the limits to be read, which draws the warning if it wasn't kept closed.
    await page.waitForTimeout(3000);
    assert.equal(await page.locator('.limit-bar').count(), 0, 'and stays closed after a reload');
    await page.evaluate(() => localStorage.removeItem('yoke.dismissed-banners'));

    await open('accounts&limitpause');
    // Every project's status read, so the banner names all the accounts it will.
    let was = '';
    for (let now = await page.locator('.limit-bar').textContent(); now !== was; now = await page.locator('.limit-bar').textContent()) {
      was = now;
      await page.waitForTimeout(1500);
    }
    await page.screenshot({ path: `${out}/2-paused${tag}.png`, ...top });
    await page.getByRole('button', { name: 'Close paused-agents warning' }).click();
    await page.locator('.limit-bar').waitFor();
    await page.screenshot({ path: `${out}/3-paused-closed${tag}.png`, ...top });
    const bar = await page.locator('.limit-bar').textContent();
    assert.ok(!bar.includes('hit its limit'), bar);
    // The closed warning keeps its Move paused agents button, which is offered nowhere else.
    assert.equal(await page.locator('.limit-bar .limit-move').count(), 1, `the closed warning keeps Move paused agents: ${bar}`);
    assert.equal((await page.locator('.limit-bar .limit-move').textContent()).trim(), 'Move paused agents');
    assert.ok(bar.includes('Agents paused on a limit.'), bar);
    await page.reload();
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.waitForTimeout(3000);
    assert.ok(!(await page.locator('body').textContent()).includes('hit its limit'), 'still closed after a reload, while statuses load');
    await page.evaluate(() => localStorage.removeItem('yoke.dismissed-banners'));
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
