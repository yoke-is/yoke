// Headless check of Settings → Your phone for phones paired through Yoke's test server: the
// section says so, and one press pairs again on the live server.
//   python3 scripts/check-ui.py -- node dev/phoneTestServer.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  page.setDefaultTimeout(12_000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?phonestaging&signedin=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'settings' }));
  const section = page.locator('section.phone');
  await section.waitFor();
  await section.scrollIntoViewIfNeeded();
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
    console.log('ok phone test server');
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
