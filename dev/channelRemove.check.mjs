// Headless check of removing an empty channel from its settings once its first Undo is gone: Undo adds it
// back with who it was for, and a channel with messages, or with one waiting for Approve, says why it stays.
//   python3 scripts/check-ui.py -- node dev/channelRemove.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  await page.goto(`${process.env.YOKE_MOCK_URL}?members=3&demochannels&calm&silent&relay=up`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  // The mock's own seeding can throw before this.
  page.on('pageerror', (e) => errors.push(e.message));
  const side = page.locator('.channel-settings-panel');
  const row = (name) => page.locator('.channel-row').filter({ has: page.locator('.channel-name', { hasText: new RegExp(`^${name}$`) }) });
  const add = async (name, only) => {
    await page.locator('.channel-add').click();
    await page.locator('.channel-input').fill(name);
    if (only) {
      await page.locator('.channel-form .channel-everyone').uncheck();
      await page.locator('.channel-form .channel-person').first().check();
    }
    await page.locator('.channel-form').getByRole('button', { name: 'Add', exact: true }).click();
    await row(name).waitFor();
  };
  await add('ideas', true);
  const whom = await row('ideas').locator('.channel-people').textContent();
  // Adding another takes the first one's Undo.
  await add('later');
  await row('ideas').click();
  await page.locator('.channel-settings').click();
  await side.locator('.channel-remove').waitFor();
  assert.equal(await side.locator('.channel-undo').count(), 0);
  await page.screenshot({ path: `${out}/channel-remove-offered.png` });
  assert.equal(await side.locator('.channel-remove').textContent(), 'Remove group');
  await side.locator('.channel-remove').click();
  await side.waitFor({ state: 'detached' });
  assert.equal(await row('ideas').count(), 0);
  assert.equal(await page.locator('.channel-row.current .channel-name').textContent(), 'General');
  assert.equal(await page.locator('.group-list .channel-removed').count(), 1);
  await page.screenshot({ path: `${out}/channel-removed.png` });
  await page.locator('.channel-removed').getByRole('button', { name: 'Undo' }).click();
  await row('ideas').waitFor();
  assert.equal(await row('ideas').locator('.channel-people').textContent(), whom);
  assert.equal(await page.locator('.channel-removed').count(), 0);
  console.log('ideas: removed, and back', whom);

  // A guest's message comes to wait in it while its settings are open: Remove goes away.
  await row('ideas').click();
  await page.locator('.channel-settings').click();
  await side.locator('.channel-remove').waitFor();
  await page.evaluate(() => window.__heldIn('ideas'));
  await side.locator('.channel-stays').waitFor();
  assert.equal(await side.locator('.channel-remove').count(), 0);
  console.log(await side.locator('.channel-stays').textContent());
  await page.screenshot({ path: `${out}/channel-waiting.png` });

  await page.locator('.channel-row[data-channel="c-design"]').click();
  await page.locator('.channel-settings').click();
  await side.locator('.channel-stays').waitFor();
  assert.equal(await side.locator('.channel-remove').count(), 0);
  console.log(await side.locator('.channel-stays').textContent());
  await page.screenshot({ path: `${out}/channel-stays.png` });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
