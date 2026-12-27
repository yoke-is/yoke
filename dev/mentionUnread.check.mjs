// Headless check: unread @-mentions of the host show as a blue count on the project's sidebar row
// and on the channel that holds them, open or not; reading the messages in the chat clears both, and
// a new mention while the host is elsewhere in Yoke shows a notice in the window. An invited person
// away from Yoke with General open finds the count on General when they look.
//   python3 scripts/check-ui.py -- node dev/mentionUnread.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { openProjectMenu } from './projectMenu.mjs';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // Yoke starts in the back, so nothing on screen is read until the check brings it to the front.
  await page.addInitScript(() => {
    window.__front = false;
    Document.prototype.hasFocus = () => window.__front;
  });
  await page.goto(`${process.env.YOKE_MOCK_URL}?people&mentioned&demochannels&relay=up&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.locator('.msg', { hasText: 'the launch date moved' }).first().waitFor();

  // The sidebar lists projects in a dropdown under the open one.
  const sideBadge = async () => {
    await openProjectMenu(page);
    return page.locator('ul.projects .proj.mentioned .mention-badge').first().textContent({ timeout: 2000 }).catch(() => null);
  };
  const channelBadge = (id) => page.locator(`[data-channel="${id}"] .channel-mentions`).textContent({ timeout: 500 }).catch(() => null);
  const blueMarks = () => page.locator('.rail-answer.mention').count();

  // In another channel, General says it holds two mentions; so does the project's row.
  await page.locator('[data-channel="c-launch"]').click();
  await page.waitForTimeout(300);
  assert.equal(await channelBadge('general'), '@2', "General counts its two unopened mentions");
  assert.equal(await page.locator('[data-channel="general"] .channel-waiting').count(), 0, 'a mention is not counted as waiting on an answer');
  assert.equal(await sideBadge(), '@2', "the project's row counts them too");
  await page.locator('.side').screenshot({ path: `${out}/mention-unread${tag}-sidebar.png` });
  await page.locator('.thread-box').screenshot({ path: `${out}/mention-unread${tag}-channels.png` });

  // Back in General with Yoke in the back: on screen but not read yet.
  await page.locator('[data-channel="general"]').click();
  await page.waitForTimeout(1500);
  assert.equal(await blueMarks(), 2, 'not read while Yoke is in the back');
  assert.equal(await channelBadge('general'), '@2', 'the open channel counts them too until they are read');
  await page.locator('.thread-box').screenshot({ path: `${out}/mention-unread${tag}-open-channel.png` });

  // In front, the mentions on screen are read within a moment, and every count clears.
  await page.evaluate(() => { window.__front = true; window.dispatchEvent(new Event('focus')); });
  await page.waitForFunction(() => !document.querySelector('.rail-answer.mention, .channel-mentions'), null, { timeout: 5000 });
  await openProjectMenu(page);
  await page.waitForFunction(() => !document.querySelector('ul.projects .proj.mentioned'), null, { timeout: 5000 });
  await page.locator('[data-channel="c-launch"]').click();
  await page.waitForTimeout(300);
  assert.equal(await channelBadge('general'), null, "General's count is gone once read");
  await page.locator('.side').screenshot({ path: `${out}/mention-unread${tag}-sidebar-read.png` });
  await page.locator('.thread-box').screenshot({ path: `${out}/mention-unread${tag}-channels-read.png` });

  // Elsewhere in Yoke, a new mention shows a notice in the window.
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  await page.waitForTimeout(300);
  await page.evaluate(() => window.__mentionNow('@Ana one more: the logo needs your sign-off.'));
  const notice = page.locator('.toast', { hasText: 'Priya Nair mentioned you in' });
  await notice.waitFor({ timeout: 15000 });
  const said = await notice.textContent();
  console.log('notice', said);
  assert.match(said, /Priya Nair mentioned you in .+: @Ana one more: the logo needs your sign-off\./);
  await page.screenshot({ path: `${out}/mention-unread${tag}-notice.png` });
  assert.equal(await sideBadge(), '@', 'the new mention is counted on the row');
  assert.deepEqual(errors, []);

  const guest = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  guest.on('pageerror', (e) => errors.push(e.message));
  await guest.addInitScript(() => {
    window.__front = false;
    Document.prototype.hasFocus = () => window.__front;
  });
  await guest.goto(`${process.env.YOKE_MOCK_URL}?mode=guest&calm&silent&relay=up&update=none`);
  await guest.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await guest.locator('[data-channel="general"].current').waitFor();
  const badge = guest.locator('[data-channel="general"] .channel-mentions');
  assert.equal(await badge.count(), 0, 'nothing mentions them yet');
  await guest.evaluate(async () => {
    const { state } = await import('/src/app.ts');
    const room = state.joined[0].room;
    const hello = { type: 'sent', id: 'hello-1', at: Date.now(), text: '@Sam hello', to: room, label: 'Shared project', author: { name: 'DROdio', role: 'host' } };
    // In the mock's saved thread, so it is still there when the window reads the thread again.
    const key = `yoke-mock-thread-${room}`;
    localStorage.setItem(key, JSON.stringify([...JSON.parse(localStorage.getItem(key) ?? '[]'), hello]));
    // The window reads the thread again on this event; it still isn't in front, so nothing is read.
    window.dispatchEvent(new Event('focus'));
  });
  await badge.waitFor({ timeout: 15000 });
  assert.equal(await badge.getAttribute('aria-label'), '1 message mentions you, not opened yet');
  await guest.locator('.msg', { hasText: 'hello' }).waitFor({ timeout: 5000 });
  await guest.screenshot({ path: `${out}/mention-unread${tag}-guest.png` });
  await guest.evaluate(() => { window.__front = true; window.dispatchEvent(new Event('focus')); });
  await badge.waitFor({ state: 'detached', timeout: 5000 });
  assert.ok(await guest.locator('.msg', { hasText: 'hello' }).isVisible(), 'read, not gone');
  assert.ok(await guest.evaluate(() => Object.values(localStorage).some((v) => v.includes('hello-1') && !v.includes('@Sam'))), 'kept as opened');
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
