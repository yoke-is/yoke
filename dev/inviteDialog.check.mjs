// Headless check of Share's secret links: one role dropdown and one Create secret link button,
// worked from the keyboard; Invite history open with each link's people, length and Revoke; and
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
  const role = dialog.getByRole('combobox', { name: 'Secret link role' });
  const create = dialog.getByRole('button', { name: 'Create secret link' });
  await role.waitFor();
  assert.equal(await create.count(), 1);

  // From the keyboard: pick Viewer, pass the length, press the button. Focus stays on it.
  await role.focus();
  await page.keyboard.type('Viewer');
  assert.equal(await role.inputValue(), 'viewer');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  const row = (title) => dialog.locator('.share-invite.active', { hasText: title });
  await row('Viewer secret link').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Create secret link');
  await role.selectOption('collaborator');
  await create.click();
  await row('Collaborator secret link').locator('.share-invite-people').waitFor();
  assert.ok(await dialog.locator('.share-history').evaluate((d) => d.open), 'the history is open without a press');
  const names = await row('Collaborator secret link').locator('.share-person-name').allInnerTexts();
  assert.equal(names.length, 1);
  assert.equal(await row('Viewer secret link').locator('.share-invite-people, .share-joined').count(), 0);
  assert.equal(await dialog.getByText('No one yet').count(), 0);

  for (const width of [1280, 760]) {
    await page.setViewportSize({ width, height: 900 });
    const fit = await dialog.evaluate((d) => {
      const box = d.getBoundingClientRect();
      const out = [...d.querySelectorAll('.share-link-form > *, .share-invite-acts > *, .share-invite-state')].filter((e) => {
        const r = e.getBoundingClientRect();
        return r.left < box.left || r.right > box.right;
      });
      const mid = [...d.querySelectorAll('.share-link-form > *')].map((e) => { const r = e.getBoundingClientRect(); return Math.round(r.top + r.height / 2); });
      return { over: d.scrollWidth - d.clientWidth, out: out.length, rows: new Set(mid).size };
    });
    assert.deepEqual(fit, { over: 0, out: 0, rows: 1 }, `the form is one line and nothing leaves the dialog at ${width}`);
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

  // A role with a link gets that one, and Share says so; a failure says why.
  await create.click();
  await dialog.locator('.share-note', { hasText: 'Collaborator already had a secret link' }).waitFor();
  await page.evaluate(() => (window.__fail = true));
  await create.click();
  await dialog.locator('.share-note', { hasText: "Sharing can't make links right now." }).waitFor();
  assert.ok(await create.isEnabled());
  await dialog.screenshot({ path: `${out}/3-failed.png` });
  const asked = await page.evaluate(() => window.__asked.map(([c, a, l]) => (c === 'room_link' ? [c, a, l] : [c, l])));
  assert.deepEqual(asked, [['room_link', 'viewer', null], ['room_link', 'collaborator', null], ['room_link_lasts', 3_600_000], ['room_link_revoke', null], ['room_link', 'collaborator', null], ['room_link', 'collaborator', null]]);
  assert.deepEqual(errors, []);
  console.log('ok: one Create secret link by role, and a history that shows and changes each link');
} finally {
  await browser.close();
}
