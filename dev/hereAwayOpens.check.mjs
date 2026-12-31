// Headless check: on a new account, with no iMessage chat chosen, nothing opens the Here / Away
// settings but a press on their own button. Pressing Away says to choose a chat, and that note
// opens them.
//   python3 scripts/check-ui.py -- node dev/hereAwayOpens.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.', tag = process.env.SHOT_TAG ?? 'after';
for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await engine.launch({ headless: true });
  try {
    for (const width of [1280, 900]) {
      const page = await browser.newPage({ viewport: { width, height: 760 }, deviceScaleFactor: 2 });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&presence=setup`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      const settings = page.locator('.availability-popover');
      const away = page.locator('.availability-modes').getByRole('button', { name: 'Away' });
      await away.waitFor();
      // Past one background read, which runs every 5 s.
      await page.waitForTimeout(6_000);
      assert.equal(await settings.count(), 0, 'closed on its own');
      await away.click();
      await page.waitForTimeout(500);
      await page.screenshot({ path: `${out}/here-away-${name}-${width}-${tag}.png` });
      assert.equal(await settings.count(), 0, 'Away leaves the settings closed');
      const note = page.getByRole('button', { name: 'Choose iMessage chat' });
      const [box, bar] = [await note.boundingBox(), await page.locator('.app-bar').boundingBox()];
      assert.ok(box.x + box.width <= width && box.y >= bar.y && box.y + box.height <= bar.y + bar.height, JSON.stringify({ box, bar }));
      await note.click();
      await settings.waitFor();
      await settings.getByRole('button', { name: 'Close' }).click();
      assert.equal(await settings.count() + await note.count(), 0, 'Close puts both away');
      await page.getByRole('button', { name: 'Here/Away settings' }).click();
      await settings.waitFor();
      assert.deepEqual(errors, []);
      await page.close();
    }
    console.log('ok', name);
  } finally {
    await browser.close();
  }
}
