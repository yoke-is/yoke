// Headless check of Settings' Macs section in the mock: the other Macs, a line under one it can't
// reach, Add a Mac, and imac's pairing with Yoke's node in each of its states. No Swarms page is
// left to open.
//   python3 scripts/check-ui.py -- node dev/settingsMacs.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { openSettings } from './settings.mjs';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?unreachable=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  // ⌘⇧S no longer opens a Swarms page.
  await page.keyboard.press('Meta+Shift+KeyS');
  assert.equal(await page.locator('.swarms, .swarms-breadcrumb').count(), 0);
  await openSettings(page);
  const macs = page.locator('section.macs-section');
  await macs.locator('.macs li').first().waitFor();
  await macs.scrollIntoViewIfNeeded();
  const lines = await macs.locator('.macs li').allTextContents();
  console.log('Macs:', JSON.stringify(lines));
  assert.ok(lines.some((l) => l.includes("Can't reach")), 'an unreachable Mac says so');
  await page.screenshot({ path: `${out}/macs-1-list.png` });
  await macs.getByRole('button', { name: 'Add a Mac' }).click();
  await macs.locator('#mac-setup').waitFor();
  await page.screenshot({ path: `${out}/macs-2-add.png` });
  // imac's row in each pairing state, then Keep agents connected followed to Paired.
  const states = {
    unpaired: ['Keep agents connected', null],
    pairing: [null, "Copying Yoke's node…"],
    paired: ['Unpair', 'Agents stay connected'],
    needs_update: ['Update', "imac needs Yoke's node updated"],
    key_changed: ['Unpair', 'imac answered with a different key, so Yoke stopped using it. Unpair, then pair it again if you changed it'],
    failed: ['Keep agents connected', "Couldn't start Yoke's node: imac didn't answer over SSH"],
  };
  for (const [state, [control, words]] of Object.entries(states)) {
    await page.goto(`${process.env.YOKE_MOCK_URL}?update=none&machines=${state}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await openSettings(page);
    const row = page.locator('section.macs-section .macs li', { hasText: 'imac' });
    await row.locator('strong').waitFor();
    if (words) await row.locator('.mac-pairing', { hasText: words }).waitFor();
    else assert.equal(await row.locator('.mac-pairing').count(), 0, state);
    const pairing = row.locator('button:not(.mac-forget)');
    assert.equal(await pairing.count(), control ? 1 : 0, state);
    if (control) assert.equal(await pairing.textContent(), control, state);
    await row.scrollIntoViewIfNeeded();
    await page.locator('section.macs-section').screenshot({ path: `${out}/macs-pairing-${state}.png` });
    console.log(state, JSON.stringify(await row.textContent()));
  }
  await page.goto(`${process.env.YOKE_MOCK_URL}?update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await openSettings(page);
  const imac = page.locator('section.macs-section .macs li', { hasText: 'imac' });
  await imac.locator('button.mac-pair').click();
  await imac.locator('.mac-pairing', { hasText: "Copying Yoke's node…" }).waitFor();
  await imac.locator('.mac-pairing', { hasText: 'Agents stay connected' }).waitFor({ timeout: 15_000 });
  // Forget this Mac asks first, then takes imac's Mac (Pool House iMac) out of Yoke; Site, a
  // project on imac, stays in Projects.
  await page.screenshot({ path: `${out}/macs-forget-0-before.png` });
  await imac.locator('button.mac-forget').click();
  await imac.locator('.mac-forget-ask').waitFor();
  await imac.scrollIntoViewIfNeeded();
  await page.locator('section.macs-section').screenshot({ path: `${out}/macs-forget-1-ask.png` });
  await imac.locator('button.mac-forget-yes').click();
  await page.waitForFunction(() => !JSON.parse(localStorage.getItem('yoke-mock-projects') ?? '[]').some((p) => p.name === 'Pool House iMac'));
  await page.waitForTimeout(500);
  // Settings stays open, and imac's line stays for Site with nothing left to forget.
  await imac.locator('button.mac-forget').waitFor({ state: 'detached' });
  assert.equal(await imac.locator('.mac-forget-ask').count(), 0);
  await page.screenshot({ path: `${out}/macs-forget-2-done.png` });
  const names = await page.evaluate(() => JSON.parse(localStorage.getItem('yoke-mock-projects') ?? '[]').map((p) => p.name));
  console.log('projects after forget:', JSON.stringify(names));
  assert.ok(names.includes('Site') && !names.includes('Pool House iMac'), JSON.stringify(names));
  assert.deepEqual(errors, []);
  console.log('settings macs: OK');
} finally {
  await browser.close();
}
