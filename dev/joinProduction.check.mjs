// The yoke.is invite page as the production Worker serves it, for a staging room's reusable invite.
// Start the Worker locally with production's settings (nothing is deployed), then run this:
//   cd relay && WRANGLER_SEND_METRICS=false npx wrangler dev --env production --local --ip 127.0.0.1 \
//     --port 4321 --host yoke.is --local-upstream yoke.is --upstream-protocol https
//   python3 scripts/check-ui.py -- node dev/joinProduction.check.mjs OUT_DIR
// JOIN_WORKER overrides the local Worker's address.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const worker = process.env.JOIN_WORKER ?? 'http://127.0.0.1:4321';
const room = '0123456789abcdef0123456789abcdef';
const fragment = 'k=MOCK&i=MOCK&n=Arcanist&r=viewer&relay=https://relay-staging.yoke.is';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // The browser asks yoke.is; the local Worker answers, so the page runs on yoke.is's origin.
  await page.route('https://yoke.is/join/**', async (route) => {
    const served = await fetch(`${worker}${new URL(route.request().url()).pathname}`);
    route.fulfill({ status: served.status, headers: Object.fromEntries(served.headers), body: await served.text() });
  });
  await page.goto(`https://yoke.is/join/${room}#${fragment}`);
  await page.locator('#invite').waitFor({ state: 'visible' });
  await page.screenshot({ path: `${out}/yoke-is-join-staging-invite.png` });
  assert.equal(await page.locator('#open').isVisible(), true, 'Open in browser is offered');
  assert.equal(await page.locator('#open').getAttribute('href'), `https://app-staging.yoke.is/join/${room}#${fragment}`);
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
