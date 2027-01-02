// Headless check that Share offers Team lead: a choice between Admin and Collaborator that
// reaches the app as `lead` from both Copy secret link and Email invite.
//   python3 scripts/check-ui.py -- node dev/teamLeadInvite.check.mjs OUT_DIR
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
      if (cmd === 'room_link' || cmd === 'room_invite_email') window.__asked.push([cmd, args?.role]);
      return invoke(cmd, args, ...rest);
    };
  });
  await page.locator('.side button.people-invite').click();
  const dialog = page.locator('[role="dialog"][aria-label^="Share the "]');
  const names = dialog.locator('.share-role-name');
  await names.first().waitFor();
  assert.deepEqual(await names.allInnerTexts(), ['Admin', 'Team lead', 'Collaborator', 'Viewer']);
  await dialog.getByRole('radio', { name: 'Team lead Can add, like a Collaborator for now' }).check();
  await dialog.getByRole('button', { name: 'Copy secret link' }).click();
  await dialog.locator('.share-next').waitFor();
  await dialog.locator('.share-history > summary').click();
  await dialog.locator('.share-invite', { hasText: 'Team lead secret link' }).waitFor();

  await dialog.locator('input.room-email').fill('lee@example.com');
  await dialog.getByRole('button', { name: 'Email invite' }).click();
  await dialog.locator('.share-sent', { hasText: 'Emailed to lee@example.com' }).waitFor();
  await dialog.screenshot({ path: `${out}/1-dialog.png` });
  assert.deepEqual(await page.evaluate(() => window.__asked), [['room_link', 'lead'], ['room_invite_email', 'lead']]);
  assert.deepEqual(errors, []);
  console.log('ok: Team lead offered in Share (secret link, Email invite)');
} finally {
  await browser.close();
}
