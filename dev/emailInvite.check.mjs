// Headless check of Email invite in the Share dialog: emailed, sent again, withdrawn, and withdrawn
// after someone had already used it; then one that couldn't be emailed, with a link to copy instead.
//   python3 scripts/check-ui.py -- node dev/emailInvite.check.mjs OUT_DIR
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
  await page.locator('.side button.people-invite').click();
  const dialog = page.locator('[role="dialog"][aria-label^="Share the "]');
  await dialog.locator('input.room-email').waitFor();
  const rows = () => dialog.locator('.share-person.invited').allInnerTexts();
  const invite = async (email, role) => {
    await dialog.locator(`.share-role input[value="${role}"]`).check();
    await dialog.locator('input.room-email').fill(email);
    await dialog.getByRole('button', { name: 'Email invite' }).click();
    await dialog.locator('.share-sent', { hasText: `Emailed to ${email}` }).waitFor();
  };
  await page.screenshot({ path: `${out}/1-dialog.png` });
  const card = dialog.locator('.share-email');
  const send = dialog.locator('button.share-send');
  assert.equal(await send.evaluate((b) => b.classList.contains('link')), false, 'Email invite is a button, not a link');
  // Hold the first send so its Sending… state can be seen, then let it go and see Sent.
  await page.evaluate(() => {
    const tauri = window.__TAURI_INTERNALS__;
    const { invoke } = tauri;
    window.__invoke = invoke;
    tauri.invoke = async (cmd, ...rest) => {
      if (cmd === 'room_invite_email') await new Promise((r) => (window.__letSend = r));
      return invoke(cmd, ...rest);
    };
  });
  await dialog.locator('.share-role input[value="owner"]').check();
  await dialog.locator('input.room-email').fill('ada@example.com');
  await send.click();
  await dialog.locator('button.share-send[aria-disabled="true"]', { hasText: 'Sending…' }).waitFor();
  const bg = () => send.evaluate((b) => getComputedStyle(b).backgroundColor);
  await page.mouse.move(5, 5);
  const resting = await bg();
  await send.hover();
  assert.equal(await bg(), resting, 'the greyed Sending… button takes no hover colour');
  await card.screenshot({ path: `${out}/1a-sending.png` });
  await page.evaluate(() => window.__letSend());
  await dialog.locator('button.share-send.sent', { hasText: 'Sent' }).waitFor();
  await page.mouse.move(5, 5);
  const green = await bg();
  await send.hover();
  assert.equal(await bg(), green, 'Sent stays green under the pointer');
  assert.notEqual(green, resting);
  await dialog.locator('.share-sent', { hasText: 'Emailed to ada@example.com' }).waitFor();
  await card.screenshot({ path: `${out}/1b-sent.png` });
  await page.evaluate(() => (window.__TAURI_INTERNALS__.invoke = window.__invoke));
  // Typing the next address makes it Email invite again.
  await dialog.locator('input.room-email').fill('bo@example.com');
  assert.equal(await send.innerText(), 'Email invite');
  await dialog.locator('input.room-email').fill('');
  await invite('bo@example.com', 'viewer');
  await invite('ada@example.com', 'viewer');
  console.log(await rows());
  assert.equal((await rows()).length, 3, 'a second invite to one address keeps the first row');
  const first = dialog.getByRole('button', { name: 'Withdraw the Admin invite to ada@example.com' });
  await first.hover();
  await page.screenshot({ path: `${out}/2-emailed.png` });
  await first.click();
  await dialog.locator('.room-note', { hasText: 'The Admin invite to ada@example.com no longer works.' }).waitFor();
  console.log(await rows());
  assert.deepEqual((await rows()).map((r) => r.includes('Admin')), [false, false], 'the Admin invite went, not the Viewer one');
  await page.mouse.move(5, 5);
  await page.screenshot({ path: `${out}/3-withdrawn.png` });
  // The mock's invites are never used: answer that this one was.
  await page.evaluate(() => {
    const tauri = window.__TAURI_INTERNALS__;
    const { invoke } = tauri;
    tauri.invoke = async (cmd, ...rest) => (cmd === 'room_link_revoke' ? true : invoke(cmd, ...rest));
  });
  await dialog.getByRole('button', { name: 'Withdraw the Viewer invite to bo@example.com' }).click();
  await dialog.locator('.room-note', { hasText: 'The Viewer invite to bo@example.com was already used. To take out whoever used it, use Remove under People.' }).waitFor();
  assert.equal((await rows()).length, 1);
  await page.mouse.move(5, 5);
  await page.screenshot({ path: `${out}/4-withdrawn-used.png` });
  // A relay that can't email: Share says so in view, and Copy invite link makes one to send.
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&relay=up&update=none&invitemail=down`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('.side button.people-invite').click();
  await dialog.locator('input.room-email').fill('cy@example.com');
  await dialog.getByRole('button', { name: 'Email invite' }).click();
  const note = dialog.locator('.room-note[role="alert"]', { hasText: "Yoke couldn't email the invite, so its link was turned off." });
  await note.waitFor();
  assert.equal((await rows()).length, 0);
  assert.equal(await dialog.locator('input.room-email').inputValue(), 'cy@example.com');
  await page.mouse.move(5, 5);
  await page.screenshot({ path: `${out}/5-not-emailed.png` });
  const copyInvite = note.getByRole('button', { name: 'Copy invite link' });
  const box = await copyInvite.boundingBox();
  assert.ok(box && box.y >= 0 && box.y + box.height <= 900, 'Copy invite link is in view');
  await copyInvite.click();
  await dialog.locator('.room-note', { hasText: 'Invite link copied. Send it only to cy@example.com' }).waitFor();
  assert.match(await page.evaluate(() => navigator.clipboard.readText()), /^https:\/\/yoke\.is\/join#mock-invite/);
  assert.match((await rows()).join(), /cy@example\.com[^]*Link copied/);
  await page.mouse.move(5, 5);
  await page.screenshot({ path: `${out}/6-link-copied.png` });
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
