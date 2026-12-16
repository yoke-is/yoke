// Headless look at "Tell it to go on" after an agent was interrupted, for the host and each
// invited role. "Go on" is a steer, so it shows to exactly those whose message box offers to steer
// (host and Owner; Collaborator once the host lets a Collaborator steer), and never to a Viewer.
//   python3 scripts/check-ui.py --base origin/main -- node dev/goOn.check.mjs OUT_DIR
// check-ui sets SHOT_TAG (after, then before). Both runs take every picture, then assert, so the
// before run fails where main hides the way back from someone who may steer.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const failures = [];
try {
  for (const access of [null, 'owner', 'collaborator', 'viewer']) {
    const who = access ?? 'host';
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?update=none&silent=1${access ? `&mode=guest&relay=up&access=${access}` : ''}`);
    await page.locator('html[data-mock-ready]').waitFor();
    await page.locator('.composer-wrap textarea').waitFor();
    // The idle agent "reviewer" was asked something, then interrupted by the host.
    await page.evaluate(async (guest) => {
      const { call, state } = await import('/src/app.ts');
      const id = state.selected;
      const now = Date.now();
      const author = guest ? { author: { id: 'user_sam', name: 'Sam', role: 'guest' } } : {};
      await call('chat_record', { id, event: { type: 'sent', id: `go-on-${now}`, at: now - 2000, text: '@reviewer look at the flaky test', to: id, label: 'reviewer', cook: 'reviewer', ...author } });
      await call('chat_record', { id, event: { type: 'interrupted', id: `go-on-i-${now}`, at: now - 1000, to: id, label: 'reviewer', cook: 'reviewer', author: { id: 'host', name: 'DROdio', role: 'host' } } });
    }, !!access);
    const waiting = page.locator('.working.interrupted-wait').last();
    await waiting.waitFor();
    await waiting.scrollIntoViewIfNeeded();
    await page.locator('.chat-main, main').first().screenshot({ path: `${out}/go-on-${who}-${tag}.png` });
    const steerHint = (await page.locator('.composer-wrap textarea').getAttribute('placeholder')).includes('to steer one mid-task');
    const offered = await waiting.getByRole('button', { name: 'Tell it to go on' }).count() === 1;
    if (offered !== steerHint) failures.push(`${who}: the way back is ${offered ? '' : 'not '}offered, but the message box ${steerHint ? 'offers' : "doesn't offer"} to steer`);
    if (access === 'viewer' && offered) failures.push('viewer: offered the way back');
    if (offered) {
      await waiting.getByRole('button', { name: 'Tell it to go on' }).click();
      await page.locator('.working.steered').last().waitFor();
      if (await page.locator('.send-error, [role="alert"]').count()) failures.push(`${who}: pressing it showed an error`);
    }
    if (errors.length) failures.push(`${who}: ${errors.join('; ')}`);
    console.log(`${who}: way back ${offered ? 'offered' : 'not offered'}, steer hint ${steerHint ? 'shown' : 'not shown'}`);
    await page.close();
  }
  assert.deepEqual(failures, []);
  console.log('go-on check passed');
} finally {
  await browser.close();
}
