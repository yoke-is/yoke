// Headless look at "Tell it to go on" after an agent was interrupted, for the host and each
// invited role. "Go on" is a steer, so it shows to the host and an Owner only. An Owner's goes
// through when the agent lets their requests through (here, at YOLO); otherwise the host's app
// refuses it and the window says why.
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
    // A Viewer has no message box.
    if (access !== 'viewer') await page.locator('.composer-wrap .vc-text').waitFor();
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
    const offered = await waiting.getByRole('button', { name: 'Tell it to go on' }).count() === 1;
    if (offered !== (who === 'host' || who === 'owner')) failures.push(`${who}: the way back is ${offered ? '' : 'not '}offered`);
    if (offered && who === 'owner') {
      await waiting.getByRole('button', { name: 'Tell it to go on' }).click();
      await page.getByText('The owner approves each request to their agents first').waitFor();
      if (await page.locator('.working.steered').count()) failures.push('owner: steered an agent that asks the owner first');
      await page.locator('.chat-main, main').first().screenshot({ path: `${out}/go-on-owner-refused-${tag}.png` });
      await page.evaluate(async () => {
        const { call, state } = await import('/src/app.ts');
        await call('agent_autonomy_set', { id: state.selected, cook: 'reviewer', setting: { level: 'yolo', approves: [] }, responsible: true, expect: 0 });
      });
    }
    if (offered) {
      await waiting.getByRole('button', { name: 'Tell it to go on' }).click();
      await page.locator('.working.steered').last().waitFor();
      if (await page.locator('.send-error, [role="alert"]').count()) failures.push(`${who}: pressing it showed an error`);
    }
    if (errors.length) failures.push(`${who}: ${errors.join('; ')}`);
    console.log(`${who}: way back ${offered ? 'offered' : 'not offered'}`);
    await page.close();
  }
  assert.deepEqual(failures, []);
  console.log('go-on check passed');
} finally {
  await browser.close();
}
