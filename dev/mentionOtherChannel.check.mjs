// Headless check: with a project's chat open on one channel, an @-mention in another is a notice in
// the window that names the channel, and a banner once Yoke is in the back; one in the channel on
// screen is neither. For the host and an invited person, in Chromium and WebKit.
//   python3 scripts/check-ui.py -- node dev/mentionOtherChannel.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';
import { record } from './threadFixture.mjs';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch({ headless: true, ...(engine === chromium && process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  try {
    for (const [who, query, me] of [['host', 'members=3', 'Me'], ['guest', 'mode=guest', 'Sam']]) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.addInitScript(() => { window.__front = true; Document.prototype.hasFocus = () => window.__front; });
      await page.goto(`${process.env.YOKE_MOCK_URL}?${query}&demochannels&calm&silent&relay=up&update=none`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      await page.locator('[data-channel="general"].current').waitFor();
      await page.waitForTimeout(2500);
      const mention = (text, channel) => page.evaluate(([t, c]) => window.__agentMentions('01SEEDLOCAL', t, c), [`@${me} ${text}`, channel]);
      const banners = () => page.evaluate(() => (window.__banners ?? []).filter((b) => /mentioned you/.test(b.title)).map((b) => b.body));

      await mention('can you check the launch copy?', 'c-launch');
      const notice = page.locator('.toast', { hasText: 'mentioned you in' });
      await notice.waitFor({ timeout: 15000 });
      assert.equal(await notice.textContent(), `Dragon mentioned you in #launch: @${me} can you check the launch copy?`, who);
      await page.screenshot({ path: `${out}/mention-other-channel${tag}-${who}-${engine.name()}.png` });
      assert.deepEqual(await banners(), [], `${who}: in front, no banner`);
      await notice.waitFor({ state: 'detached' });

      // In a message of the channel itself: an answer is folded into its thread, out of sight.
      await record(page, { type: 'sent', id: '01INGENERAL', at: Date.now(), text: `@${me} this one is in General.`, to: '01SEEDLOCAL', label: 'AD', author: { id: 'm2', name: 'Bo Chen', role: 'guest' } });
      await page.locator('.msg', { hasText: 'this one is in General.' }).first().waitFor({ timeout: 15000 });
      await page.waitForTimeout(1000);
      assert.equal(await page.locator('.toast').count(), 0, `${who}: a mention on screen has no notice`);

      await page.evaluate(() => { window.__front = false; });
      await mention('and the pricing page?', 'c-launch');
      await page.waitForFunction(() => (window.__banners ?? []).some((b) => /pricing page/.test(b.body)), null, { timeout: 15000 });
      assert.deepEqual(await banners(), [`@${me} and the pricing page?`], `${who}: one banner, for the mention while away`);
      // Its click opens the message, in its channel.
      await page.evaluate(() => { window.__front = true; window.__clickBanner(window.__banners.findIndex((b) => /pricing page/.test(b.body))); });
      await page.locator('[data-channel="c-launch"].current').waitFor({ timeout: 5000 });
      await page.locator('.msg', { hasText: 'and the pricing page?' }).first().waitFor({ timeout: 5000 });
      assert.deepEqual(errors, []);
      console.log('ok', engine.name(), who);
      await page.close();
    }
  } finally {
    await browser.close();
  }
}
