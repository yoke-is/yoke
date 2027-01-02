// Headless check that Share makes a secret link for the length picked, shows when it stops, and
// changes it from the invite history.
//   python3 scripts/check-ui.py -- node dev/linkLasts.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&relay=up&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(() => {
    const tauri = window.__TAURI_INTERNALS__;
    const { invoke } = tauri;
    window.__asked = [];
    tauri.invoke = async (cmd, args, ...rest) => {
      if (cmd === 'room_link' || cmd === 'room_link_lasts') window.__asked.push([cmd, args?.lasts ?? null]);
      return invoke(cmd, args, ...rest);
    };
  });
  await page.locator('.side button.people-invite').click();
  const dialog = page.locator('[role="dialog"][aria-label^="Share the "]');
  const pick = dialog.getByRole('combobox', { name: 'Secret link expiry' });
  await dialog.locator('.share-settings > summary').click();
  await pick.waitFor();
  assert.deepEqual(await pick.locator('option').allInnerTexts(), ['1 minute', '1 hour', '1 day', '1 week', '1 month', '1 year', 'Never']);
  assert.equal(await pick.inputValue(), 'never');
  await pick.selectOption({ label: '1 week' });
  await dialog.getByRole('radio', { name: /^Viewer/ }).check();
  await dialog.getByRole('button', { name: 'Copy secret link' }).click();
  await dialog.locator('.share-next').waitFor();
  await dialog.locator('.share-history > summary').click();
  const viewer = dialog.locator('.share-invite').filter({ hasText: 'Viewer secret link' });
  await viewer.waitFor();
  assert.match(await viewer.locator('.share-invite-state').innerText(), /^Open · expires [A-Z][a-z]{2} \d+$/);
  await dialog.locator('.share-history').screenshot({ path: `${out}/1-week-link.png` });

  const change = dialog.getByRole('combobox', { name: 'Change to: Viewer secret link' });
  await change.selectOption({ label: '1 hour' });
  await dialog.locator('.room-note', { hasText: 'Viewer secret link now works for 1 hour from now.' }).waitFor();
  await dialog.locator('.share-invite-state', { hasText: /^Open · expires (?:[A-Z][a-z]{2} \d+, )?\d/ }).waitFor();
  await dialog.locator('.share-history').screenshot({ path: `${out}/2-history-hour.png` });
  await dialog.screenshot({ path: `${out}/3-dialog.png` });
  assert.deepEqual(await page.evaluate(() => window.__asked), [['room_link', 604_800_000], ['room_link_lasts', 3_600_000]]);
  assert.deepEqual(errors, []);
  console.log('ok: Share makes a link for the length picked and changes it from the history');
} finally {
  await browser.close();
}
