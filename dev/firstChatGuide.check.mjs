// Headless check: a project's empty chat starts with examples that fill the message box, send nothing,
// and stay hidden once closed.
//   python3 scripts/check-ui.py -- node dev/firstChatGuide.check.mjs OUT_DIR
// Mock: ?relay=up&signedin=1&silent=1&update=none, whose Yoke project opens on its empty chat.
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const url = new URL(process.env.YOKE_MOCK_URL);
for (const [k, v] of Object.entries({ relay: 'up', signedin: '1', silent: '1', update: 'none' })) url.searchParams.set(k, v);

for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await engine.launch({ headless: true });
  try {
    for (const [width, height] of [[1280, 860], [820, 640]]) {
      const page = await browser.newPage({ viewport: { width, height } });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      const open = async () => {
        await page.goto(url.href);
        await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
        await page.locator('.chat-start').waitFor();
      };
      await open();
      const guide = page.locator('.chat-guide'), box = page.locator('.composer-wrap .vc-text').first();
      const examples = guide.locator('li button');
      assert.equal(await examples.count(), 4);
      const column = await page.locator('main.chat').boundingBox();
      for (const part of [...await examples.all(), page.getByRole('button', { name: 'Hide these examples for good' })]) {
        const at = await part.boundingBox();
        assert.ok(at.x >= column.x && at.x + at.width <= column.x + column.width, 'every control fits the chat');
      }
      await page.screenshot({ path: `${out}/${name}-${width}-guide.png` });
      const words = await examples.nth(1).textContent();
      await examples.nth(1).click();
      assert.equal(await box.evaluate((el) => el.value), words);
      assert.ok(await box.evaluate((el) => el === document.activeElement), 'the message box has the focus');
      // Past a redraw, nothing was sent: the guide would be gone.
      await page.waitForTimeout(4500);
      assert.equal(await examples.count(), 4, 'nothing was sent');
      await page.screenshot({ path: `${out}/${name}-${width}-filled.png` });
      await page.getByRole('button', { name: 'Hide these examples for good' }).focus();
      await page.keyboard.press('Enter');
      await guide.waitFor({ state: 'detached' });
      assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Invite people', 'focus goes to the control that is left');
      await open();
      assert.equal(await guide.count(), 0, 'still hidden after a reload');
      await page.screenshot({ path: `${out}/${name}-${width}-hidden.png` });
      await page.evaluate(() => localStorage.removeItem('yoke.dismissed-banners'));
      await open();
      await examples.first().click();
      await box.press('Enter');
      await guide.waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally { await browser.close(); }
}
console.log('first chat guide check: ok');
