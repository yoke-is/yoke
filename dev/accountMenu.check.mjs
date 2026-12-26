// Headless check of the sidebar's account row and menu in the mock: signed out, signed in, menu open,
// Check for updates, and an update ready.
//   python3 scripts/check-ui.py -- node dev/accountMenu.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const open = async (query) => {
    await page.goto(`${process.env.YOKE_MOCK_URL}?${query}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.side .account').waitFor();
    await page.mouse.move(700, 400);
  };
  const side = page.locator('nav.side');
  const menu = page.locator('.account-menu');
  const items = async () => (await menu.locator('[role=menuitem], [role=menuitemcheckbox], .menu-head').allTextContents()).map((t) => t.replace(/What's new in [\d.]+/, "What's new in X"));

  await open('update=none');
  for (const gone of ['Swarms', 'Settings', 'Help']) assert.equal(await side.getByRole('button', { name: gone, exact: true }).count(), 0, `${gone} left the sidebar`);
  await side.getByRole('button', { name: 'Sign up or log in' }).waitFor();
  await page.screenshot({ path: `${out}/1-signed-out.png` });
  await side.getByRole('button', { name: 'Settings and updates' }).click();
  await menu.waitFor();
  assert.deepEqual(await items(), ['Settings', 'Help', 'What\'s new in X', 'Check for updates', 'Install updates automatically']);
  await page.screenshot({ path: `${out}/2-signed-out-menu.png` });
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'detached' });
  await side.getByRole('button', { name: 'Sign up or log in' }).click();
  await page.locator('[role=dialog][aria-label="Sign up or log in"]').waitFor();

  await open('signedin=1&update=none');
  const row = side.locator('.account-row');
  assert.equal(await row.textContent(), 'AAna Lee');
  await page.screenshot({ path: `${out}/3-signed-in.png` });
  await row.click();
  await menu.waitFor();
  assert.deepEqual(await items(), ['AAna LeeHooli hackathon', 'Edit profile', 'Settings', 'Help', 'Sign out', 'What\'s new in X', 'Check for updates', 'Install updates automatically']);
  await menu.getByRole('menuitem', { name: 'Check for updates' }).click();
  await menu.locator('.menu-version', { hasText: 'Up to date' }).waitFor();
  await page.mouse.move(700, 400);
  await page.screenshot({ path: `${out}/4-signed-in-menu.png` });
  await menu.locator('.menu-head').click();
  await menu.getByRole('menuitem', { name: 'Delete account' }).waitFor();
  await page.mouse.move(700, 400);
  await page.screenshot({ path: `${out}/5-account-actions.png` });
  // A press outside closes it.
  await page.mouse.click(700, 400);
  await menu.waitFor({ state: 'detached' });
  // A click outside on a real control closes the menu and still does what that control does.
  await row.click();
  await menu.waitFor();
  await side.locator(':scope > button', { hasText: 'Inbox' }).click();
  await menu.waitFor({ state: 'detached' });
  await page.getByText('Tasks that need you').first().waitFor({ timeout: 3000 });

  // The mock's background check finds 0.2.0 a second after launch.
  await open('signedin=1&update=ready');
  await side.locator('.update-dot').waitFor({ timeout: 5000 });
  const prompt = page.locator('.update-prompt');
  if (await prompt.count()) await prompt.getByRole('button', { name: 'Close' }).click();
  await row.click();
  await menu.locator('.menu-version', { hasText: 'Update ready' }).waitFor();
  await menu.getByRole('menuitem', { name: 'Update now' }).waitFor();
  await page.mouse.move(700, 400);
  await page.screenshot({ path: `${out}/6-update-ready.png` });

  assert.deepEqual(errors, []);
  console.log('account menu: OK');
} finally {
  await browser.close();
}
