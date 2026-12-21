// Headless check of Settings → Accounts when this Mac's own Claude login is signed in to a saved
// account: that account has one card, which says the Mac's login is on it too, and there is no
// separate "This Mac's Claude login" card.
//   python3 scripts/check-ui.py -- node dev/macLogin.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?accounts&maclogin`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('nav.side .account button.account-row, nav.side .account .account-more').first().click();
  const item = page.getByRole('menuitem', { name: 'Settings', exact: true });
  await item.click();
  await item.waitFor({ state: 'detached' });
  const card = (id) => page.locator(`.account[data-id="${id}"]`);
  await card('01jpersonal').waitFor();
  await page.locator('main h2').filter({ hasText: /^Accounts$/ }).first().evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await page.screenshot({ path: `${out}/accounts-mac-login${tag}.png` });
  await card('01jpersonal').screenshot({ path: `${out}/accounts-mac-login-card${tag}.png` });
  if (!tag || tag === '-after') {
    assert.equal(await card('claude-default').count(), 0, "no second card for this Mac's login");
    assert.equal((await card('01jpersonal').locator('.mac-login').textContent()).trim(), "This Mac's own Claude login is signed in to this account too.");
    assert.equal(await card('01jwork').locator('.mac-login').count(), 0);
    assert.ok((await card('01jpersonal').locator('.tap-offer').textContent()).includes("this Mac's own login, ~/.claude/settings.json"), "the status line offered is this Mac's own login's");
    assert.equal(await card('codex-default').count(), 1, "the Codex login is still listed");
    assert.ok((await card('01jpersonal').textContent()).includes('5-hour: 62% used'), "the Mac's usage shows on its card");
    // The banner counts the accounts Settings lists: Personal, Work and the Codex login.
    assert.ok((await page.locator('body').textContent()).includes('1 of 3 accounts near limit'), 'the banner counts one login once');
  }
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
