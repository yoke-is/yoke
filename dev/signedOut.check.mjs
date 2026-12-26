// Headless check of signed-out accounts: the banner at the top names the signed-out one and opens
// Settings → Accounts, whose card says Signed out with Sign in again instead of a meter, and an
// account whose sign-in couldn't be checked says so. Once the sign-in finishes, the card shows it.
//   python3 scripts/check-ui.py -- node dev/signedOut.check.mjs OUT_DIR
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
  await page.goto(`${process.env.YOKE_MOCK_URL}?accounts&signedout&limit=20`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  if (after) await page.locator('.limit-signed-out').waitFor();
  else await page.waitForTimeout(3000);
  await page.screenshot({ path: `${out}/1-banner${tag}.png`, clip: { x: 0, y: 0, width: 1280, height: 120 } });
  if (after) {
    const text = await page.locator('.limit-signed-out').textContent();
    assert.ok(text.includes('Claude account “DROdio AmForge” is signed out and needs to sign in again.'), text);
    assert.ok(!text.includes('Lab'), `an unchecked account isn't named: ${text}`);
    await page.locator('.signed-out-open').click();
  } else {
    await page.evaluate(() => window.setMode?.({ kind: 'settings' }));
  }
  const card = (id) => page.locator(`.settings .account[data-id="${id}"]`);
  await card('01jamforge').waitFor();
  await card('01jamforge').scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/2-accounts${tag}.png` });
  if (after) {
    assert.equal((await card('01jamforge').locator('.meter.signed-out').textContent()).trim(), 'Signed out');
    assert.ok(!(await card('01jamforge').textContent()).includes('% used'), 'no usage meter for a signed-out account');
    assert.ok((await card('01jlab').textContent()).includes("Couldn't check sign-in"));
    await card('01jamforge').getByRole('button', { name: 'Sign in again' }).click();
    await page.locator('.settings .accounts .notice').waitFor();
    assert.ok((await card('01jamforge').textContent()).includes('Waiting for the sign-in in Terminal'));
    await page.screenshot({ path: `${out}/3-signing-in${tag}.png` });
    // The mock's sign-in finishes 2.5 s after the click; the card says so long before the 30 s refresh.
    await card('01jamforge').getByText('No data yet').waitFor({ timeout: 6000 });
    assert.equal(await card('01jamforge').getByRole('button', { name: 'Ask before working in each project' }).count(), 1);
    assert.equal(await page.locator('.settings .accounts').getByRole('button', { name: 'Allow' }).count(), 0);
    await page.screenshot({ path: `${out}/5-signed-in${tag}.png` });
  }
  if (after) {
    // Over a usage warning the signed-out row keeps its own red.
    await page.goto(`${process.env.YOKE_MOCK_URL}?accounts&signedout&limit=93`);
    const row = page.locator('.limit-signed-out');
    await row.waitFor();
    await page.locator('.limit-chip').waitFor();
    assert.equal(await row.evaluate((el) => getComputedStyle(el).backgroundColor), 'rgb(251, 237, 235)');
    await page.screenshot({ path: `${out}/4-over-usage${tag}.png`, clip: { x: 0, y: 0, width: 1280, height: 160 } });
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
