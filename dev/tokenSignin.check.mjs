// Headless check of one-year tokens: the banner warns of a token ending within 14 days beside a
// signed-out account; in Settings → Accounts the token account shows its end date, and the
// signed-out folder account takes a token in its own card, then shows Renew token, and Stop using
// token puts it back on its folder login.
//   python3 scripts/check-ui.py -- node dev/tokenSignin.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const after = !tag || tag === '-after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?accounts&signedout&tokens&limit=20`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('.limit-signed-out').waitFor();
  await page.screenshot({ path: `${out}/1-banner${tag}.png`, clip: { x: 0, y: 0, width: 1280, height: 120 } });
  if (after) {
      const text = await page.locator('.limit-signed-out').textContent();
      assert.ok(text.includes('Claude account “DROdio AmForge” is signed out and needs to sign in again.'), text);
      assert.ok(text.includes('The one-year token of Claude account “Night shift” ends in 9 days. Renew it in Settings.'), text);
    }
    await page.locator('.signed-out-open').click();
    const card = (id) => page.locator(`.settings .account[data-id="${id}"]`);
    // Main has no token accounts in its mock; its shot is of the same place in Settings.
    const shown = card(after ? '01jnight' : '01jamforge');
    await shown.waitFor();
    await shown.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${out}/2-token-ending${tag}.png` });
    if (after) {
    assert.match(await card('01jnight').locator('.token-line.warn').textContent(), /^Its one-year token ends in 9 days, on .+\. Renew it before then\.$/);
    assert.equal(await card('01jnight').locator('button.use-token').textContent(), 'Renew token');
    assert.match(await card('01jwork').locator('.token-line').textContent(), /^Runs on a one-year token until /);
    assert.equal(await card('claude-default').locator('button.use-token').count(), 0);

    const amforge = card('01jamforge');
    await amforge.scrollIntoViewIfNeeded();
    await amforge.locator('button.use-token').click();
    await amforge.getByText('Sign in as amforge@example.com.', { exact: false }).waitFor();
    assert.ok((await amforge.locator('.signin').textContent()).includes("can't use Remote Control or claude.ai connectors"));
    await amforge.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${out}/3-token-signin${tag}.png` });
    await amforge.locator('input[name="signin-code"]').fill('mock-code');
    await amforge.getByRole('button', { name: 'Send code' }).click();
    await amforge.getByText('DROdio AmForge now runs its agents on a one-year token. The token is for amforge@example.com.', { exact: false }).waitFor({ timeout: 6000 });
    await amforge.locator('button.use-token', { hasText: 'Renew token' }).waitFor();
    assert.match(await amforge.locator('.token-line').textContent(), /^Runs on a one-year token until /);
    assert.equal(await amforge.locator('.meter.signed-out').count(), 0);
    await amforge.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${out}/4-token-saved${tag}.png` });
    assert.ok((await amforge.locator('.token-cancel').textContent()).includes("doesn't cancel it at Anthropic"));
    // Stop using token puts it back on its folder login and says the token isn't cancelled.
    await amforge.locator('button.stop-token').click();
    await amforge.locator('button.use-token', { hasText: 'Use a one-year token' }).waitFor();
    const notice = await page.locator('.settings .accounts .notice').textContent();
    assert.ok(notice.startsWith('DROdio AmForge is back on its folder login.'), notice);
    assert.ok(notice.includes("doesn't cancel it at Anthropic"), notice);
    assert.equal(await amforge.locator('.token-line').count(), 0);
    await page.locator('.settings .accounts .notice').scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${out}/5-token-stopped${tag}.png` });
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
