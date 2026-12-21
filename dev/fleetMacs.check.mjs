// Headless check: a project on another Mac (Site, on imac) is never offered as a Mac, and a Mac
// opened from a project's panel (Pool House iMac) offers only the way back, never "Add to Projects
// list". Both stay listed with the person's Macs in every project. Run with --base for before shots.
//   python3 scripts/check-ui.py --base origin/main -- node dev/fleetMacs.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { openProjectMenu } from './projectMenu.mjs';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const panel = page.locator('aside.panel');
  // Site, a project on imac, from the sidebar.
  await openProjectMenu(page);
  await page.locator('nav.side button.proj', { hasText: 'Site' }).click();
  await panel.locator('h2', { hasText: 'Agents in Site' }).waitFor();
  await page.waitForTimeout(600);
  await panel.screenshot({ path: `${out}/fleet-site-panel-${tag}.png` });
  const sitePrompt = await panel.locator('.remote-switch').count();
  // The Mac it shares imac with is listed under Site's agents too.
  assert.ok(await panel.locator('.remote-mac', { hasText: 'Pool House iMac' }).count() > 0, 'the Mac shows in Site');
  // Its chat opens from the Mac row's menu.
  await panel.locator('.remote-mac').hover();
  await panel.locator('.remote-mac .more-btn').click();
  await panel.locator('.remote-mac [role=menuitem][aria-label="Open its chat"]').click();
  await panel.locator('h2', { hasText: 'Agents in Pool House iMac' }).waitFor();
  const back = panel.locator('.remote-switch .back');
  await back.waitFor();
  await page.waitForTimeout(400);
  await panel.screenshot({ path: `${out}/fleet-mac-opened-${tag}.png` });
  const note = await panel.locator('.remote-switch').textContent();
  console.log(tag, JSON.stringify({ sitePrompt, note }));
  if (tag === 'after') {
    assert.equal(sitePrompt, 0, 'no "Show it with your Macs" on a project');
    assert.equal(note.trim(), 'Back to Site');
  }
  assert.deepEqual(errors, []);
  console.log('ok fleet Macs', tag);
} finally {
  await browser.close();
}
