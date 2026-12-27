// Headless check of Settings → Your phone for phones paired through Yoke's test server: the
// section says so, and one press pairs again on the live server, or says to sign in first and
// changes nothing when this Mac is signed out.
//   python3 scripts/check-ui.py -- node dev/phoneTestServer.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const errors = [];
  const open = async (flags) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
    page.setDefaultTimeout(12_000);
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?phonestaging&update=none${flags}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'settings' }));
    const section = page.locator('section.phone');
    await section.waitFor();
    await section.scrollIntoViewIfNeeded();
    return section;
  };
  const section = await open('&signedin=1');
  const move = section.getByRole('button', { name: 'Pair again on the live server' });
  if (tag === 'before') {
    // Main's section has no word of the test server.
    await section.getByRole('button', { name: 'Pair iPhone' }).waitFor();
    await section.screenshot({ path: `${out}/phone-test-server-${tag}.png` });
    console.log('before: shot taken');
  } else {
    await section.getByText("Your phones are paired through Yoke's test server").waitFor();
    await move.waitFor();
    await section.screenshot({ path: `${out}/phone-test-server-${tag}.png` });
    await move.click();
    await section.locator('img.phone-qr').waitFor();
    assert.equal(await section.getByText('test server').count(), 0, 'the note goes once the new code is up');
    await section.screenshot({ path: `${out}/phone-test-server-paired-${tag}.png` });
    const signedOut = await open('');
    const again = signedOut.getByRole('button', { name: 'Pair again on the live server' });
    await again.click();
    await signedOut.getByText('Sign up or log in first to pair a phone. Your phones are still paired.').waitFor();
    assert.deepEqual([await again.isEnabled(), await signedOut.getByRole('button', { name: 'Unpair all phones' }).count(), await signedOut.locator('img.phone-qr').count()], [true, 1, 0], 'signed out, the pairing stays and no code is made');
    await signedOut.screenshot({ path: `${out}/phone-test-server-signed-out-${tag}.png` });
    console.log('ok phone test server');
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
