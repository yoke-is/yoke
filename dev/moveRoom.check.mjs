// Run with: python3 scripts/check-ui.py -- node dev/moveRoom.check.mjs OUT_DIR
// A project shared on Yoke's test server offers Move sharing to the live server in Share; pressing it
// moves the room and the offer goes.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const output = process.argv[2];
assert.ok(output, 'Pass a directory for the screenshots.');
assert.ok(process.env.YOKE_MOCK_URL, 'Start this check with scripts/check-ui.py.');
await mkdir(output, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(15_000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&relay=up&testserver`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
  await page.getByRole('button', { name: /invite people/i }).first().click();
  await page.getByRole('button', { name: 'Copy secret link' }).waitFor();
  const move = page.getByRole('button', { name: 'Move sharing to the live server' });
  await move.waitFor();
  await page.screenshot({ path: join(output, `move-room-${tag}.png`) });
  await move.click();
  const sure = page.getByRole('button', { name: 'Move sharing', exact: true });
  await sure.waitFor();
  await page.screenshot({ path: join(output, `move-room-confirm-${tag}.png`) });
  await sure.click();
  await sure.waitFor({ state: 'detached' });
  await move.waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Copy secret link' }).waitFor();
  await page.screenshot({ path: join(output, `move-room-moved-${tag}.png`) });
  assert.deepEqual(errors, []);
  console.log('move-room check passed');
} finally {
  await browser.close();
}
