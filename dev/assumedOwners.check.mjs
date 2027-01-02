// Headless check that agents added while nobody was signed in aren't asked about when no one else has
// signed in on this Mac, and that Settings lists them with an Undo that works both ways.
// Shots in both colour schemes and in a narrow window.
//   python3 scripts/check-ui.py -- node dev/assumedOwners.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { openSettings } from './settings.mjs';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const [colorScheme, width] of [['light', 1280], ['dark', 1280], ['light', 760]]) {
    const page = await browser.newPage({ viewport: { width, height: 800 }, deviceScaleFactor: 2, colorScheme });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin&ownerask=mac&assumedowners`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.getByText('hazel').first().waitFor();
    assert.equal(await page.getByRole('region', { name: 'Whose agents these are' }).count(), 0, 'nothing is asked');
    await openSettings(page);
    const list = page.locator('.assumed-owners');
    await list.getByText('Yours: ', { exact: true }).waitFor();
    await list.scrollIntoViewIfNeeded();
    const shot = (name) => page.screenshot({ path: `${out}/${name}-${colorScheme}-${width}.png` });
    await shot('yours');
    assert.ok(await list.evaluate((el) => el.scrollWidth <= el.clientWidth), 'the list fits');
    await list.getByRole('button', { name: /^Undo/ }).click();
    await list.getByText('Not yours: ', { exact: true }).waitFor();
    await shot('undone');
    await list.getByRole('button', { name: /^They're mine/ }).click();
    await list.getByText('Yours: ', { exact: true }).waitFor();
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('ok: not asked, listed in Settings, undone and taken back');
} finally {
  await browser.close();
}
