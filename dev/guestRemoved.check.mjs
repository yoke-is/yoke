// Headless look at a guest the host removed: their Yoke leaves the project on its own and says who
// removed them from what, on a Mac that also hosts and in a guest-only window that starts over.
//   python3 scripts/check-ui.py -- node dev/guestRemoved.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { openProjectMenu } from './projectMenu.mjs';

const out = process.argv[2] ?? tmpdir();
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const errors = [];
  const open = async (query) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?${query}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    return page;
  };
  // The projects menu's rows. Only the project on screen shows while it is closed.
  const projects = async (page) => {
    await openProjectMenu(page);
    await page.locator('nav.side .project-menu').waitFor();
    return page.locator('nav.side .project-menu .proj .name').allTextContents();
  };
  const OWN = ['Yoke', 'Site'];

  // A Mac that hosts its own projects and joined one: before, the joined project is in its projects menu.
  let page = await open('joined&update=none');
  await openProjectMenu(page);
  await page.locator('nav.side .project-menu .proj', { hasText: 'Shared project' }).waitFor();
  assert.deepEqual(await projects(page), [...OWN, 'Shared project'], 'the joined project is listed');
  await page.screenshot({ path: `${out}/0-before-joined.png` });
  await page.close();

  // Removed: the joined project leaves the menu, with the note.
  page = await open('joined&revoked&update=none');
  await page.locator('.toast', { hasText: 'Marlow removed you from Shared project.' }).waitFor();
  assert.deepEqual(await projects(page), OWN, 'the removed project left the list, and only it');
  await page.screenshot({ path: `${out}/1-host-mac-removed.png` });
  await page.close();

  // Stopped sharing (or the project deleted).
  page = await open('joined&revoked=deleted&update=none');
  await page.locator('.toast', { hasText: 'Marlow stopped sharing Shared project.' }).waitFor();
  assert.deepEqual(await projects(page), OWN, 'the project no longer shared left the list, and only it');
  await page.screenshot({ path: `${out}/2-host-mac-stopped-sharing.png` });
  await page.close();

  // A guest-only Mac: Leave reloads to the first-run screen, and the note shows there once.
  page = await open('mode=guest&revoked&relay=up&update=none');
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent?.includes('removed you from'), null, { timeout: 15_000 });
  // This Yoke is a guest nowhere now, so it can take a new invite.
  await page.getByText('Have an invite link?').waitFor();
  await page.screenshot({ path: `${out}/3-guest-window-removed.png` });
  // Told once: not kept past the toast.
  await page.waitForFunction(() => localStorage.getItem('yoke.guest.shutOutNote') === null);

  await page.close();

  // Out of two projects while Yoke was closed: both notes show together, in a guest-only window
  // once it has started over, and on a Mac that also hosts.
  page = await open('mode=guest&joined&revoked&relay=up&update=none');
  await page.getByText('Have an invite link?').waitFor();
  await page.locator('.toast', { hasText: 'removed you from Shared project.' }).waitFor();
  const told = (await page.locator('.toast').innerText()).split('\n');
  assert.equal(told.length, 2, `a line for each project: ${told}`);
  await page.screenshot({ path: `${out}/4-guest-window-removed-from-two.png` });
  await page.close();

  page = await open('joined=2&revoked&update=none');
  await page.locator('.toast', { hasText: 'removed you from Shared project.' }).waitFor();
  assert.equal((await page.locator('.toast').innerText()).split('\n').length, 2, 'a line for each project');
  assert.deepEqual(await projects(page), OWN, 'both left the list');
  await page.screenshot({ path: `${out}/5-host-mac-removed-from-two.png` });

  assert.deepEqual(errors, []);
  console.log('guest removed check passed');
} finally {
  await browser.close();
}
