// Headless check of Delete account's warning in the mock: the projects that go with it and how many
// people lose each, a copy saved, and the button staying off until it is agreed to.
//   python3 scripts/check-ui.py -- node dev/deleteAccount.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    const size = `${viewport.width}x${viewport.height}`;
    const page = await browser.newPage({ viewport, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&update=none&erases`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const row = page.locator('nav.side .account-row');
    if (!(await row.isVisible())) await page.getByRole('button', { name: 'Projects', exact: true }).click();
    await row.click();
    await page.locator('.account-menu .menu-head').click();
    await page.getByRole('menuitem', { name: 'Delete account' }).click();
    const dialog = page.locator('.account-confirm');
    await dialog.getByText('12 other people lose it').waitFor();
    const go = dialog.getByRole('button', { name: 'Delete account permanently' });
    assert.ok(await go.isDisabled(), 'off until agreed');
    await page.screenshot({ path: `${out}/${size}-warning.png` });
    await dialog.getByRole('button', { name: 'Save a copy of Community garden' }).click();
    await dialog.getByText(/^Saved Community garden .*\.json to Downloads\.$/).waitFor();
    await dialog.getByRole('checkbox').check();
    assert.ok(await go.isEnabled());
    const box = await dialog.boundingBox(), button = await go.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= viewport.width, 'the dialog fits the width');
    assert.ok(button.y + button.height <= viewport.height, 'the button is on screen');
    await page.screenshot({ path: `${out}/${size}-saved.png` });
    assert.deepEqual(errors, []);
    await page.close();
    console.log(`${size}: the warning, a copy and the confirmation passed.`);
  }
} finally { await browser.close(); }
