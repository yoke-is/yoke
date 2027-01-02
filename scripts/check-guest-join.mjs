// Join with a link in the dev mock: a redeem error shows the core's own text, and a good link joins
// the host's room as Sam. Run: python3 scripts/check-ui.py -- node scripts/check-guest-join.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
if (!process.env.YOKE_MOCK_URL || !process.argv[2]) throw Error('Set YOKE_MOCK_URL and pass a screenshot folder');
const out = process.argv[2];
const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {})});
try {
  const page = await browser.newPage({viewport: {width: 1280, height: 860}});
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const join = async (query) => {
    await page.goto(process.env.YOKE_MOCK_URL + '?mode=fresh&relay=up&update=none' + query);
    await page.locator('html[data-mock-ready]').waitFor({state: 'attached'});
    await page.getByLabel('Invite link').fill('https://yoke.is/join/' + 'a'.repeat(32) + '#k=mock-key&i=mock-secret');
    await page.getByRole('button', {name: 'Join', exact: true}).click();
    // Joining asks for a sign-in first; the mock's sign-in then carries on with the join.
    await page.getByRole('dialog').getByRole('button', {name: 'Log in', exact: true}).click();
  };
  await join('&joinerror=not_member');
  await page.locator('.first-run-join .error').filter({hasText: "This link can't let your Yoke account in."}).waitFor();
  await page.screenshot({path: `${out}/1-not-member.png`});
  await join('');
  // Kept on window: waitForFunction takes an async predicate's promise as true, and never waits.
  await page.evaluate(async () => { window.__app = (await import('/src/app.ts')).state; });
  await page.waitForFunction(() => window.__app.role === 'guest');
  await page.locator('main.welcome').waitFor({state: 'detached'});
  assert.equal(await page.evaluate(async () => (await import('/src/app.ts')).state.projects.length), 1, 'a joined guest lists only the room');
  await page.screenshot({path: `${out}/2-joined.png`});
  assert.deepEqual(errors, []);
  console.log('PASS guest join: redeem error text, then joined as a guest');
} finally {
  await browser.close();
}
