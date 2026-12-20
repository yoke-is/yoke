// Headless check, in WebKit as Yoke's window is, that Settings holds still while worker setup waits
// for a Codex sign-in: nothing above what the person is reading moves while Yoke keeps checking
// every 2 s. WebKit keeps no scroll anchor, so any line that comes and goes above the view moves
// the whole page under the reader.
//   python3 scripts/check-ui.py -- node dev/settingsScroll.check.mjs OUT_DIR
import { webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { openSettings } from './settings.mjs';

const out = process.argv[2] ?? '.';
const browser = await webkit.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // worker-slow keeps each background check in flight for seconds; answered at once, a check's
  // "Checking…" line could come and go between samples and the check would pass on the bug.
  await page.goto(`${process.env.YOKE_MOCK_URL}?worker-one-mac&worker-codex-waits&worker-slow&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await openSettings(page);
  await page.locator('section.macs-section').getByRole('button', { name: 'Add a Mac' }).click();
  const setup = page.locator('section.worker-setup');
  await setup.locator('.worker-mac input:checked').waitFor();
  await setup.getByRole('textbox', { name: 'Project folder on that Mac' }).fill('/Users/drodio/Projects');
  await page.getByRole('button', { name: 'Check this Mac' }).click();
  await setup.getByRole('button', { name: 'Set up this Mac' }).click();
  await setup.getByRole('button', { name: /^Sign in to Claude (on|for) / }).click();
  await setup.getByRole('textbox', { name: 'Claude sign-in code' }).fill('demo-code');
  await setup.getByRole('button', { name: 'Complete Claude sign-in' }).click();
  await setup.getByRole('button', { name: /^Sign in to Codex (on|for) / }).click();
  await setup.locator('.worker-code').waitFor();

  // Bring the sign-in step into view, as someone reading it while setup waits would. Settings ends
  // soon after it, so the view stops at the page's end, with the step and the next section's
  // heading in it. A line that comes and goes above the heading moves it; one that shrinks the page
  // there can't (the view is held at the end), so the setup's own height is read too.
  const step = setup.locator('.worker-signin');
  await step.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  const marks = page.locator('section.macs-section ~ section h2').first();
  const tops = [];
  const heights = [];
  for (let i = 0; i < 100; i++) {
    tops.push(await marks.evaluate((el) => Math.round(el.getBoundingClientRect().top)));
    heights.push(await setup.evaluate((el) => Math.round(el.getBoundingClientRect().height)));
    await page.waitForTimeout(100);
  }
  const moved = Math.max(...tops) - Math.min(...tops);
  const resized = Math.max(...heights) - Math.min(...heights);
  console.log(`next section's heading over 10 s: ${[...new Set(tops)].join(', ')} (moved ${moved}px); setup's height: ${[...new Set(heights)].join(', ')}`);
  await page.screenshot({ path: `${out}/settings-scroll-${process.env.SHOT_TAG ?? 'shot'}.png` });
  assert.equal(moved, 0, 'Settings moved under the reader while setup kept checking');
  assert.equal(resized, 0, 'Worker setup changed height while it kept checking');
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
