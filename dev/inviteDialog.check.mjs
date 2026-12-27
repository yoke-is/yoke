// Headless check of Share's secret links: every role with what it can do and one main button,
// Copy secret link, worked from the keyboard, which reads Copied and says what to do with the link; the
// rest folded; Invite history with each link's people, length and Revoke; and
// all of it inside the dialog at the window's default size and its narrowest.
//   python3 scripts/check-ui.py -- node dev/inviteDialog.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&relay=up&update=none&members=3`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(() => {
    const tauri = window.__TAURI_INTERNALS__;
    const { invoke } = tauri;
    window.__asked = [];
    window.__fail = false;
    tauri.invoke = async (cmd, args, ...rest) => {
      if (['room_link', 'room_link_lasts', 'room_link_revoke'].includes(cmd)) window.__asked.push([cmd, args.role ?? args.link, args.lasts ?? null]);
      if (cmd === 'room_link' && window.__fail) throw { kind: 'failed', message: "Sharing can't make links right now." };
      const got = await invoke(cmd, args, ...rest);
      // Someone joined through the Collaborator link.
      if (cmd === 'room_invites') {
        for (const v of got.history) if (v.status === 'active' && v.role === 'collaborator') v.people = ['m1'];
        for (const l of got.links) if (l.role === 'collaborator') l.joined = 1;
      }
      return got;
    };
  });
  await page.locator('.side button.people-invite').click();
  const dialog = page.locator('[role="dialog"][aria-label^="Share the "]');
  const role = (name) => dialog.getByRole('radio', { name });
  const create = dialog.locator('button.share-create');
  await role(/^Collaborator/).waitFor();
  assert.equal(await dialog.locator('.btn.primary').count(), 1, 'one main action');
  assert.deepEqual(await dialog.locator('.share-role').allInnerTexts().then((t) => t.map((x) => x.split('\n')[0].trim())), ['Admin', 'Team lead', 'Collaborator', 'Viewer']);
  assert.equal(await dialog.locator('details[open]').count(), 0, 'the rest is folded');
  await dialog.screenshot({ path: `${out}/0-first.png` });

  // From the keyboard: pick Viewer, press the button. Focus stays on it.
  await role(/^Collaborator/).focus();
  await page.keyboard.press('ArrowDown');
  assert.ok(await role(/^Viewer/).isChecked());
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  const row = (title) => dialog.locator('.share-invite.active', { hasText: title });
  await create.filter({ hasText: 'Copied' }).waitFor();
  assert.ok(await create.evaluate((b) => b === document.activeElement));
  assert.match(await dialog.locator('.share-next').innerText(), /^Viewer link copied\. Paste it in a message .* joins as Viewer\./);
  assert.match(await page.evaluate(() => navigator.clipboard.readText()), /^https:/);
  await dialog.screenshot({ path: `${out}/0-copied.png` });
  assert.equal(await dialog.locator('details[open]').count(), 0, 'a copy leaves the history folded');
  await dialog.locator('.share-history > summary').click();
  await row('Viewer secret link').waitFor();
  await role(/^Collaborator/).check();
  await create.click();
  await row('Collaborator secret link').locator('.share-invite-people').waitFor();
  const names = await row('Collaborator secret link').locator('.share-person-name').allInnerTexts();
  assert.equal(names.length, 1);
  assert.equal(await row('Viewer secret link').locator('.share-invite-people, .share-joined').count(), 0);
  assert.equal(await dialog.getByText('No one yet').count(), 0);

  for (const width of [1280, 760]) {
    await page.setViewportSize({ width, height: 900 });
    const fit = await dialog.evaluate((d) => {
      const box = d.getBoundingClientRect();
      const out = [...d.querySelectorAll('.share-role, .share-link-form > *, .share-email *, .share-invite-acts > *, .share-invite-state')].filter((e) => {
        const r = e.getBoundingClientRect();
        return r.left < box.left || r.right > box.right;
      });
      return { over: d.scrollWidth - d.clientWidth, out: out.length };
    });
    assert.deepEqual(fit, { over: 0, out: 0 }, `nothing leaves the dialog at ${width}`);
    await dialog.screenshot({ path: `${out}/1-dialog-${width}.png` });
  }
  await page.setViewportSize({ width: 1280, height: 900 });

  // One row's length and Revoke touch that link alone.
  await row('Viewer secret link').getByRole('combobox', { name: 'Change to: Viewer secret link' }).selectOption({ label: '1 hour' });
  await row('Viewer secret link').locator('.share-invite-state', { hasText: 'expires' }).waitFor();
  assert.equal(await row('Collaborator secret link').locator('.share-invite-state').innerText(), 'Open · never expires');
  await row('Viewer secret link').getByRole('button', { name: 'Revoke Viewer secret link' }).click();
  await dialog.locator('.share-note', { hasText: 'Viewer link revoked.' }).waitFor();
  const seen = async (e) => e.evaluate((n) => { const r = n.getBoundingClientRect(); return n.contains(document.elementFromPoint(r.left + 5, r.top + r.height / 2)); });
  assert.ok(await seen(dialog.locator('.share-note')), 'what Revoke did shows without scrolling');
  await row('Viewer secret link').waitFor({ state: 'detached' });
  assert.equal(await row('Collaborator secret link').count(), 1);
  await dialog.screenshot({ path: `${out}/2-revoked.png` });

  // A role with a link gets that one, and Share says so when a length was picked; a failure says why.
  await dialog.locator('.share-settings > summary').click();
  await dialog.getByRole('combobox', { name: 'Secret link expiry' }).selectOption({ label: '1 week' });
  assert.equal(await dialog.locator('.share-settings > summary').innerText(), 'Link settings: new links last 1 week');
  await create.click();
  await dialog.locator('.share-note', { hasText: 'Collaborator already had a secret link' }).waitFor();
  await page.evaluate(() => (window.__fail = true));
  await create.click();
  await dialog.locator('.share-note', { hasText: "Sharing can't make links right now." }).waitFor();
  assert.ok(await create.isEnabled());
  await dialog.screenshot({ path: `${out}/3-failed.png` });
  const asked = await page.evaluate(() => window.__asked.map(([c, a, l]) => (c === 'room_link' ? [c, a, l] : [c, l])));
  assert.deepEqual(asked, [['room_link', 'viewer', null], ['room_link', 'collaborator', null], ['room_link_lasts', 3_600_000], ['room_link_revoke', null], ['room_link', 'collaborator', 604_800_000], ['room_link', 'collaborator', 604_800_000]]);
  assert.deepEqual(errors, []);
  console.log('ok: every role shown, one Copy secret link that says it copied, and a history that shows and changes each link');
} finally {
  await browser.close();
}
