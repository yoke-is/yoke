// Headless check of moving agents paused on a limit: off by default, so the banner promises no
// move of its own; Settings turns it on; an agent kept paused from its ⋯ menu is never offered.
//   python3 scripts/check-ui.py -- node dev/keepPaused.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { openSettings } from './settings.mjs';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const open = async () => {
    await page.goto(`${process.env.YOKE_MOCK_URL}?accounts&limitpause`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.limit-bar').waitFor();
    await page.waitForFunction(() => document.querySelector('.limit-bar')?.textContent?.includes('Move paused agents'));
  };
  const top = { clip: { x: 0, y: 0, width: 1280, height: 120 } };
  const bar = () => page.locator('.limit-bar').textContent();

  await open();
  await page.screenshot({ path: `${out}/1-banner-off.png`, ...top });
  assert.ok((await bar()).includes('only if you turn that on in Settings'), await bar());

  await openSettings(page);
  const box = page.locator('input[name="move_paused"]');
  await box.waitFor();
  assert.equal(await box.isChecked(), false, 'off by default');
  await box.scrollIntoViewIfNeeded();
  await box.locator('xpath=../..').screenshot({ path: `${out}/2-settings.png` });
  await box.check();
  await page.waitForTimeout(500);

  await open();
  assert.ok((await bar()).includes('Yoke is moving its agents'), await bar());
  await page.screenshot({ path: `${out}/3-banner-on.png`, ...top });

  const mores = page.locator('button.more-btn');
  await mores.first().waitFor({ state: 'attached' });
  let kept = null;
  for (let i = 0; i < await mores.count() && !kept; i++) {
    const more = mores.nth(i);
    const name = (await more.getAttribute('aria-label')).replace('More for ', '');
    // ⋯ shows on hover; press it as a keyboard user would.
    await more.evaluate((b) => b.click());
    await page.locator('.agent-menu').waitFor();
    const item = page.locator('.agent-menu [role=menuitem]', { hasText: 'Keep paused on its limit' });
    if (await item.count()) {
      await page.locator('.agent-menu').screenshot({ path: `${out}/4-menu.png` });
      await item.click();
      kept = name;
    } else await more.evaluate((b) => b.click());
  }
  assert.ok(kept, 'some agent offers Keep paused on its limit');
  await page.waitForFunction(() => document.querySelector('.limit-bar')?.textContent?.includes('You keep 1 of them paused'));
  await page.screenshot({ path: `${out}/5-banner-kept.png`, ...top });
  const more = page.locator(`button.more-btn[aria-label="More for ${kept}"]`).first();
  await more.evaluate((b) => b.click());
  await page.locator('.agent-menu').waitFor();
  assert.equal(await page.locator('.agent-menu [role=menuitem]', { hasText: 'Let Yoke move it on a limit' }).count(), 1);
  assert.deepEqual(errors, []);
  console.log('kept', kept, '|', await bar());
} finally {
  await browser.close();
}
