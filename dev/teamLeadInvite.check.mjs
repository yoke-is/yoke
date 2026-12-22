// Headless check that Share offers Team lead: a choice in the secret link's role picker, between
// Owner and Collaborator, and in Email invite's, that reaches the app as `lead`.
//   python3 scripts/check-ui.py -- node dev/teamLeadInvite.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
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
  const role = dialog.locator('select.share-link-role');
  await role.waitFor();
  assert.deepEqual(await role.locator('option').allInnerTexts(), ['Owner', 'Team lead', 'Collaborator', 'Viewer']);
  await role.selectOption('lead');
  assert.equal(await dialog.locator('.share-role-can').innerText(), 'Can add, like a Collaborator for now');
  await dialog.getByRole('button', { name: 'Create secret link' }).click();
  await dialog.locator('.share-invite', { hasText: 'Team lead secret link' }).waitFor();

  const pick = dialog.locator('select.room-role');
  assert.deepEqual(await pick.locator('option').allInnerTexts(), ['Owner', 'Team lead', 'Collaborator', 'Viewer']);
  await pick.selectOption('lead');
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
