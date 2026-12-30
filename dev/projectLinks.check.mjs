// Headless check of links between projects: the + in the message box, the dialog, and Settings > Sharing,
// from the keyboard and with a real pointer, and that none of it shows while the feature is off.
//   python3 scripts/check-ui.py -- node dev/projectLinks.check.mjs OUT_DIR [chromium|webkit]
import playwright from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const kind = process.argv[3] ?? 'chromium';
const browser = await playwright[kind].launch({ headless: true });

async function open(query, { theme = 'light', width = 1280, height = 860 } = {}) {
  const page = await browser.newPage({ viewport: { width, height }, colorScheme: theme });
  page.setDefaultTimeout(10_000);
  page.on('pageerror', (e) => assert.fail(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?relay=up&signedin=1&silent=1&update=none${query}`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached', timeout: 60_000 });
  await page.locator('.composer-wrap .vc-text').waitFor({ timeout: 30_000 });
  page.shot = (name) => page.screenshot({ path: `${out}/${kind}-${theme}-${width}-${name}.png` });
  return page;
}
const app = (page, fn, arg) => page.evaluate(`import('/src/app.ts').then((a) => { (${fn})(a, ${JSON.stringify(arg ?? null)}); })`);
const sharing = async (page, id) => {
  await app(page, (a, id) => { a.select(id); a.setMode({ kind: 'settings' }); }, id);
  const section = page.locator('.sharing-settings');
  await section.locator('select, li, p').first().waitFor();
  await section.scrollIntoViewIfNeeded();
  return section;
};
/** Every part of `sel` lies inside the window and its text isn't cut off. */
const fits = (page, sel) => page.locator(sel).evaluate((root) => [root, ...root.querySelectorAll('*')].filter((el) => {
  const r = el.getBoundingClientRect();
  return r.width && (r.left < -1 || r.right > innerWidth + 1 || el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).display !== 'inline');
}).map((el) => el.outerHTML.slice(0, 90)));

try {
  const off = await open('');
  await off.waitForTimeout(500);
  assert.equal(await off.locator('.plus-button').count(), 0, 'off: no +');
  await app(off, (a) => a.setMode({ kind: 'settings' }));
  await off.locator('.concierge-model-settings').waitFor();
  assert.equal(await off.locator('.settings-nav button', { hasText: /^Sharing$/ }).count(), 0, 'off: Sharing is not in the list');

  await Promise.all([['light', 1280, 860], ['dark', 1280, 860], ['light', 640, 480]].map(async ([theme, width, height]) => {
    const page = await open('&projectlinks', { theme, width, height });
    const [plus, menu, dialog] = ['.plus-button', '.plus-menu', '.link-dialog'].map((s) => page.locator(s));
    const focused = (sel) => page.waitForFunction((s) => document.activeElement?.matches(s), sel);

    // With a real pointer.
    await plus.click();
    await menu.waitFor();
    assert.deepEqual(await fits(page, '.plus-menu'), []);
    await page.shot('menu');
    await page.locator('.composer-wrap .vc-text').click();
    await menu.waitFor({ state: 'detached' });
    await plus.click();
    await menu.getByRole('menuitem').click();
    await dialog.getByRole('button', { name: 'Cancel' }).click();

    // From the keyboard alone. dev/controls.check.mjs has the dialog's own keys.
    await plus.press('Enter');
    await focused('.plus-menu [role=menuitem]');
    await app(page, (a) => a.render());
    await focused('.plus-menu [role=menuitem]');
    await page.keyboard.press('Escape');
    await focused('.plus-button');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await focused('.link-dialog select');
    const offered = await dialog.locator('option').allTextContents();
    assert.ok(offered.includes('Site') && offered.includes('Plans'), `offers ${offered}`);
    assert.ok(!offered.includes('Quiet') && !offered.includes('Yoke'), 'one that refuses, and the project itself, are not offered');
    await dialog.locator('select').selectOption({ label: 'Site' });
    assert.deepEqual(await fits(page, '.link-dialog'), []);
    await page.shot('dialog');
    for (const key of ['Tab', 'Tab', 'Enter']) await page.keyboard.press(key);
    await focused('.plus-button');

    // Both projects show it; the paused ones say why.
    let section = await sharing(page, '01SEEDLOCAL');
    await section.getByText('Yoke reads Site').waitFor();
    await section.getByText('Paused: only the Owner of Launch can share it now, and an Admin made this link.').waitFor();
    await section.getByText('Paused: Quiet is set to share with no one.').waitFor();
    assert.deepEqual(await fits(page, '.sharing-settings'), []);
    await page.shot('settings');
    section = await sharing(page, '01SEEDREMOTEREPO');
    await section.getByText('Yoke reads Site', { exact: false }).waitFor();
    await section.locator('select').selectOption('none');
    await section.getByText('Paused: Site is set').waitFor();
    await section.getByRole('button', { name: /^Remove the link/ }).press('Enter');
    await section.getByText('No linked projects.', { exact: false }).waitFor();
    await focused('.sharing-settings select');
    section = await sharing(page, '01SEEDLOCAL');
    await section.getByText('Yoke reads Quiet', { exact: false }).waitFor();
    assert.equal(await section.getByText('Yoke reads Site', { exact: false }).count(), 0, 'removed on both');
    console.log(`${kind} ${theme} ${width}: ok`);
  }));

  const admin = await open('&projectlinks=admin');
  const section = await sharing(admin, '01SEEDLOCAL');
  await section.getByText('Who can share Yoke with other projects: Owner and Admins').waitFor();
  assert.equal(await section.locator('select').count(), 0, 'an Admin gets no setting to change');
  await admin.shot('admin');

  // A joined project: its Admin, asking the Owner's Yoke, and a Collaborator.
  const room = 'a'.repeat(32);
  await Promise.all([['light', 1280, 860], ['dark', 1280, 860], ['light', 640, 480]].map(async ([theme, width, height]) => {
    const page = await open('&projectlinks&joined&access=owner', { theme, width, height });
    await app(page, (a, id) => a.select(id), room);
    await page.locator('.plus-button').press('Enter');
    for (const key of ['Enter', 'Tab']) await page.keyboard.press(key);
    await page.locator('.link-dialog select').selectOption({ label: 'Plans' });
    await page.locator('.link-dialog select').press('Tab');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await page.locator('.link-dialog').waitFor({ state: 'detached' });
    const links = await sharing(page, room);
    await links.getByText('still an Admin of Tides.').waitFor();
    await links.getByText("hasn't finished moving to a server.").waitFor();
    assert.equal(await links.locator('select').count(), 0, 'the setting is plain text');
    assert.deepEqual(await fits(page, '.sharing-settings'), []);
    await page.shot('joined-admin');
    // The Owner's Yoke stops answering.
    await page.evaluate(() => {
      const t = window.__TAURI_INTERNALS__, invoke = t.invoke;
      t.invoke = (cmd, ...rest) => (cmd.startsWith('project_link') ? new Promise((_, no) => { window.giveUp = () => no({ kind: 'failed', message: "The owner's Yoke didn't answer. It has to be open and online for this; try again." }); }) : invoke(cmd, ...rest));
    });
    await links.getByRole('button', { name: /^Remove the link/ }).first().press('Enter');
    await links.getByText('Removing…').waitFor();
    await page.evaluate(() => window.giveUp());
    await links.getByText("Marlow's Yoke didn't answer.", { exact: false }).waitFor();
    assert.equal(await links.locator('li').count(), 0, 'no old links');
    await page.waitForFunction(() => document.activeElement?.textContent === 'Check again');
    await page.shot('joined-no-answer');
    await page.keyboard.press('Enter');
    await links.getByText("Asking Marlow's Yoke…").waitFor();
    // No longer an Admin: it goes at the next draw.
    await app(page, (a) => { a.state.joined[0].access = 'collaborator'; a.render(); });
    await links.waitFor({ state: 'hidden', timeout: 1000 });
    console.log(`${kind} ${theme} ${width} joined: ok`);
  }));
  const guest = await open('&projectlinks&joined');
  await app(guest, (a, id) => a.select(id), room);
  await guest.waitForTimeout(500);
  assert.equal(await guest.locator('.plus-button').count(), 0, 'a Collaborator gets no +');
  await app(guest, (a) => a.setMode({ kind: 'settings' }));
  await guest.locator('.concierge-model-settings, .form-view section').first().waitFor();
  assert.equal(await guest.locator('.sharing-settings').count(), 0, 'nor a Sharing section');
} finally {
  await browser.close();
}
