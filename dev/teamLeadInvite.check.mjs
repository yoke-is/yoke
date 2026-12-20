// Headless check that Share offers Team lead: its own secret-link card, between Owner and
// Collaborator, and a choice in Email invite's role picker that reaches the app as `lead`.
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
  await page.locator('.bar-act').filter({ hasText: 'Invite people' }).click();
  const dialog = page.locator('[role="dialog"][aria-label^="Share the "]');
  const cards = dialog.locator('.share-role');
  await cards.nth(3).waitFor();
  assert.deepEqual(await dialog.locator('.share-role-name').allInnerTexts(), ['Owner', 'Team lead', 'Collaborator', 'Viewer']);
  const lead = cards.filter({ hasText: 'Team lead' });
  assert.equal(await lead.locator('.share-role-can').innerText(), 'Can add and delete, not what an Owner made');
  // Two by two, nothing wider than the dialog, at the window's default and its narrowest.
  for (const width of [1280, 760]) {
    await page.setViewportSize({ width, height: 900 });
    const fit = await dialog.evaluate((d) => ({
      over: d.scrollWidth - d.clientWidth,
      rows: [...d.querySelectorAll('.share-role')].map((e) => Math.round(e.getBoundingClientRect().top)),
      cards: [...d.querySelectorAll('.share-role')].map((e) => e.scrollWidth - e.clientWidth),
    }));
    assert.equal(fit.over, 0, `the dialog fits at ${width}: ${JSON.stringify(fit)}`);
    assert.deepEqual(fit.cards, [0, 0, 0, 0], `no card overflows at ${width}`);
    assert.equal(fit.rows[0], fit.rows[1], `Owner and Team lead share a row at ${width}`);
    assert.equal(fit.rows[2], fit.rows[3], `Collaborator and Viewer share a row at ${width}`);
    assert.ok(fit.rows[2] > fit.rows[0], `two rows at ${width}`);
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await dialog.locator('.share-roles').screenshot({ path: `${out}/1-cards.png` });

  await lead.getByRole('button', { name: 'Create secret link' }).click();
  await lead.locator('.share-url').waitFor();
  assert.match(await lead.locator('.share-url').inputValue(), /mock-link-lead-/);
  await dialog.locator('.share-roles').screenshot({ path: `${out}/2-lead-link.png` });
  // Open, the card keeps its link, copy and Revoke inside it, at the narrowest window too.
  for (const width of [1280, 760]) {
    await page.setViewportSize({ width, height: 900 });
    const open = await lead.evaluate((c) => {
      const box = c.getBoundingClientRect();
      const inside = [...c.querySelectorAll('.share-url, .share-copy, button')].every((e) => {
        const r = e.getBoundingClientRect();
        return r.left >= box.left - 0.5 && r.right <= box.right + 0.5;
      });
      return { inside, over: c.scrollWidth - c.clientWidth, url: c.querySelector('.share-url').getBoundingClientRect().width };
    });
    assert.ok(open.inside && open.over === 0, `the open card holds its controls at ${width}: ${JSON.stringify(open)}`);
    assert.ok(open.url >= 200, `the link box stays readable at ${width}: ${JSON.stringify(open)}`);
    await dialog.locator('.share-roles').screenshot({ path: `${out}/2-lead-link-${width}.png` });
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await lead.getByRole('button', { name: 'Close Team lead link details' }).click();

  const pick = dialog.locator('select.room-role');
  assert.deepEqual(await pick.locator('option').allInnerTexts(), ['Owner', 'Team lead', 'Collaborator', 'Viewer']);
  await pick.selectOption('lead');
  await dialog.locator('input.room-email').fill('lee@example.com');
  await dialog.getByRole('button', { name: 'Email invite' }).click();
  await dialog.locator('.share-sent', { hasText: 'Emailed to lee@example.com' }).waitFor();
  await dialog.screenshot({ path: `${out}/3-dialog.png` });
  assert.deepEqual(await page.evaluate(() => window.__asked), [['room_link', 'lead'], ['room_invite_email', 'lead']]);
  assert.deepEqual(errors, []);
  console.log('ok: Team lead offered in Share (card, link, Email invite)');
} finally {
  await browser.close();
}
