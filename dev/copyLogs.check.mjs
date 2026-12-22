// Headless check: Copy logs, from the command palette, copies the cleaned log on one press and
// shows exactly what is on the clipboard, then makes a secret link of that text, copies it and
// deletes it, at a wide and a narrow window.
//   python3 scripts/check-ui.py -- node dev/copyLogs.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const [name, width, height] of [['wide', 1280, 860], ['narrow', 720, 760]]) {
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2 });
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });

    await page.keyboard.press('Meta+k');
    await page.getByRole('combobox', { name: 'Search commands' }).fill('copy logs');
    await page.getByRole('option', { name: /Copy logs/ }).waitFor();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Copy logs' });
    await dialog.waitFor();
    assert.match(await dialog.locator('p.help').textContent(), /Copying sends nothing anywhere\.$/);
    assert.equal(await dialog.locator('pre').count(), 0, 'nothing is shown as copied before the press');
    assert.equal(await dialog.locator('button.copy-logs-make-link').count(), 0, 'no link before a copy');
    await dialog.screenshot({ path: `${out}/copy-logs-${name}-1-open.png` });

    await dialog.locator('button.copy-logs-copy').click();
    await dialog.getByRole('status').filter({ hasText: 'Your Yoke logs have been copied to your clipboard.' }).waitFor();
    const shown = await dialog.locator('pre.copy-logs-text').textContent();
    const clipboard = await page.evaluate(() => navigator.clipboard.readText());
    assert.equal(clipboard, shown, 'the box shows exactly what is on the clipboard');
    assert.match(shown, /^Yoke [\d.]+\n/);
    assert.equal(await dialog.locator('button.copy-logs-copy').textContent(), 'Copy again');
    // The dialog fits the window: its buttons stay on screen.
    const box = await dialog.locator('button.copy-logs-copy').boundingBox();
    assert.ok(box && box.x + box.width <= width && box.y + box.height <= height, `${name}: Copy again is on screen`);
    await dialog.screenshot({ path: `${out}/copy-logs-${name}-2-copied.png` });

    await dialog.locator('button.copy-logs-make-link').click();
    const row = dialog.locator('li.copy-logs-link');
    await row.waitFor();
    const url = await row.locator('code').textContent();
    assert.match(url, /^https:\/\/yoke\.is\/logs\/[0-9a-f]{48}$/);
    await row.locator('button.copy-logs-link-copy').click();
    await dialog.getByRole('status').filter({ hasText: 'The link is on your clipboard.' }).waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), url);
    const del = await row.locator('button.copy-logs-link-delete').boundingBox();
    assert.ok(del && del.x + del.width <= width && del.y + del.height <= height, `${name}: Delete link is on screen`);
    await dialog.screenshot({ path: `${out}/copy-logs-${name}-3-link.png` });
    await row.locator('button.copy-logs-link-delete').click();
    await row.waitFor({ state: 'detached' });

    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log('ok: Copy logs copies on one press and shows exactly what was copied, wide and narrow', { out });
} finally {
  await browser.close();
}
