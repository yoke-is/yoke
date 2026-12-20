// Headless check of Forget on a project whose saved sharing can't be read: the confirmation says
// its shared item links stop working, Forget asks the app to close the room, and a Forget the relay
// didn't confirm offers Forget again.
//   python3 scripts/check-ui.py -- node dev/forgetSavedSharing.check.mjs OUT_DIR
// SHOT_TAG=before (check-ui.py --base) takes the pictures without the checks.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const check = tag !== 'before';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&relay=up&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  // The mock's saved rooms always read: answer as the app does for a torn room file.
  await page.evaluate(() => {
    const tauri = window.__TAURI_INTERNALS__;
    const { invoke } = tauri;
    window.forgot = [];
    tauri.invoke = async (cmd, args, ...rest) => {
      if (cmd === 'room_create') throw { kind: 'unreadable_room', message: "this project's saved sharing couldn't be read" };
      if (cmd === 'room_act' && args?.act === 'close') {
        window.forgot.push(args.id);
        if (window.forgot.length === 1) throw { kind: 'failed', message: "Sharing didn't work just now. Try again; if it keeps failing, use Report a problem." };
      }
      return invoke(cmd, args, ...rest);
    };
  });
  await page.locator('.bar-act').filter({ hasText: 'Invite people' }).click();
  const dialog = page.locator('[role="dialog"][aria-label^="Share the "]');
  await dialog.getByRole('button', { name: 'Forget saved sharing…' }).click();
  const confirm = dialog.locator('.room-note');
  await confirm.getByRole('button', { name: 'Forget', exact: true }).waitFor();
  await page.screenshot({ path: `${out}/forget-saved-sharing-${tag}.png` });
  const text = await confirm.innerText();
  console.log(text);
  if (check) {
    assert.match(text, /Links to items shared from this project stop working/);
    await confirm.getByRole('button', { name: 'Forget', exact: true }).click();
    await page.waitForFunction(() => window.forgot.length === 1);
    const again = dialog.getByRole('button', { name: 'Forget saved sharing…' });
    await again.waitFor();
    await dialog.locator('.room-note', { hasText: "Sharing didn't work just now." }).waitFor();
    await page.screenshot({ path: `${out}/forget-saved-sharing-failed-${tag}.png` });
    await again.click();
    await confirm.getByRole('button', { name: 'Forget', exact: true }).click();
    await page.waitForFunction(() => window.forgot.length === 2);
    await again.waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
  }
  console.log('ok');
} finally {
  await browser.close();
}
