// Headless check of Settings → Macs, agents and room on each Mac, in the mock: nothing is read until Read is pressed, then
// each Mac shows its room, agents, queue and claimed tasks, and one that didn't answer shows as
// unknown with why.
//   python3 scripts/check-ui.py -- node dev/fleet.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { openSettings } from './settings.mjs';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(process.env.YOKE_MOCK_URL);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await openSettings(page);
  const section = page.locator('section.fleet');
  await section.scrollIntoViewIfNeeded();
  assert.equal(await section.locator('.fleet-mac').count(), 0, 'nothing read before Read');
  // Room shows only here: a second, uncapped estimate elsewhere in Settings would contradict it.
  assert.deepEqual(await page.locator('h2', { hasText: /capacity/i }).allTextContents(), []);
  assert.equal(await page.getByRole('button', { name: 'Estimate available room' }).count(), 0);
  await section.locator('button.fleet-read').click();
  await section.locator('.fleet-mac').nth(2).waitFor();
  const macs = await section.locator('.fleet-mac').evaluateAll((els) => els.map((el) => [...el.querySelectorAll('h4, p, li')].map((x) => x.textContent)));
  assert.deepEqual(macs, [
    ['This Mac', 'Room for about 4 more (runs about 12); memory 41% free, CPU 64% idle', 'Agents: 3 working, 1 idle, 1 blocked; 2 tickets queued', 'Tasks claimed: 1', 'oak task-7k2.4: Fleet view in Settings'],
    ['studio.local', 'Room for about 6 more (runs about 8); memory 70% free, CPU 91% idle', 'Disk: 15 GB free, needs 20 GB to build', 'Agents: 0 working, 2 idle; 0 tickets queued', 'Tasks claimed: none'],
    ['offline.local', "Room unknown: its load couldn't be read", "Agents unknown: offline.local didn't answer within 60 s", 'Tasks claimed unknown'],
  ]);
  assert.equal(await section.locator('button.fleet-read').textContent(), 'Read again');
  await section.scrollIntoViewIfNeeded();
  await section.screenshot({ path: `${out}/fleet-settings.png` });
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
