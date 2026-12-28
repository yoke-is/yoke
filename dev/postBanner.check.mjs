// python3 scripts/check-ui.py -- node dev/postBanner.check.mjs OUT_DIR
// An agent's question posted in General while the person has another channel open, with Yoke in the
// background: a click on its banner shows General with that message in view, highlighted.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  await page.addInitScript(() => { let front = true; window.__front = (f) => { front = f; }; Document.prototype.hasFocus = () => front; });
  await page.goto(`${process.env.YOKE_MOCK_URL}?demochannels&members=3&calm&silent&relay=up`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  // From here on: the mock's own seeding of the channels throws before its app bridge is up.
  page.on('pageerror', (e) => errors.push(e.message));
  await page.locator('.channel-row .channel-name', { hasText: 'launch' }).click();
  await page.locator('.thread [data-msg="01MSGLAUNCH2"]').waitFor();
  // An open message keeps the thread polled.
  const text = page.locator('.vc-box .vc-text');
  await text.click();
  await text.pressSequentially('Anyone free to review the launch copy?');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(1000);
  await page.evaluate(() => window.__front(false));
  const id = await page.evaluate(() => window.__agentPosts('01SEEDLOCAL', '<!-- yoke:needs-answer -->\nYour feedback is filed, and one fix needs a yes from you.\n\nReply "B" to approve.'));
  await page.waitForFunction(() => (window.__banners ?? []).some((b) => /Your feedback is filed/.test(b.body)), null, { timeout: 20000 });
  const post = page.locator(`.thread [data-msg="${id}#0"]`);
  assert.equal(await post.count(), 0, 'the post is in General, not in the channel on screen');
  await page.screenshot({ path: `${out}/post-banner-before-click.png` });
  await page.evaluate(() => { window.__front(true); window.__clickBanner(window.__banners.findIndex((b) => /Your feedback is filed/.test(b.body))); });
  await page.locator(`.thread [data-msg="${id}#0"].shown`).waitFor({ timeout: 5000 });
  assert.match(await post.innerText(), /one fix needs a yes from you/);
  const seen = await post.evaluate((m) => { const v = m.closest('.thread').getBoundingClientRect(), r = m.getBoundingClientRect(); return r.top < v.bottom && r.bottom > v.top; });
  assert.ok(seen, 'the post is in view');
  await page.screenshot({ path: `${out}/post-banner-opened.png` });
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
