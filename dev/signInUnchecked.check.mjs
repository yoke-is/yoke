// Headless check: a saved sign-in that couldn't be checked isn't shown as signed out.
//   python3 scripts/check-ui.py -- node dev/signInUnchecked.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const [name, query, row] of [
    ['unchecked', 'signincheck=fail', "Couldn't reach sign-in"],
    ['signed-out', '', 'Sign up / Sign in'],
    ['signed-in', 'signedin=1', null],
  ]) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?${query}&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor();
    const account = page.locator('.side .account-row');
    await account.waitFor();
    const text = (await account.textContent()).trim();
    console.log({ name, text });
    if (row) assert.equal(text, row);
    else assert.ok(!/Sign up|Couldn't reach/.test(text), text);
    if (name === 'unchecked') {
      // Pressing it asks again; still unreachable, it stays, with no Sign in step.
      await page.locator('.side .sign-in-unchecked').click();
      await page.waitForTimeout(300);
      assert.equal((await account.textContent()).trim(), row);
      assert.equal(await page.locator('.dialog.signin').count(), 0);
    }
    await page.screenshot({ path: `${out}/signin-${name}.png` });
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('ok', { out });
} finally {
  await browser.close();
}
