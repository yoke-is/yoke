// Headless check of Settings > Autonomy's limits on requests from others per agent per day in the
// mock: none to start, one for each role saved as it's typed and kept across a reload, a bad number
// refused, Undo, one saved for everyone together before roles shown until it's turned off, a read
// that fails and recovers, narrow windows, none of it in Project settings, and nothing for a guest.
//   python3 scripts/check-ui.py -- node dev/requestCap.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { openProjectSettings } from './projectMenu.mjs';
import { openSettings } from './settings.mjs';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const open = async (query) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}${query}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    return { page, errors };
  };
  const { page, errors } = await open('');
  const again = async () => {
    await page.reload();
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await openSettings(page);
  };
  const part = page.locator('.settings .autonomy .request-cap');
  const box = (key) => part.locator(`input[name="request-cap-${key}"]`);
  const says = (text) => part.locator('[role="status"]').getByText(text).waitFor();
  const type = async (key, text) => { await box(key).fill(text); await box(key).press('Tab'); };
  const project = await openProjectSettings(page);
  assert.equal(await project.locator('.request-cap').count(), 0);
  await project.getByRole('button', { name: 'Close' }).click();
  await openSettings(page);
  await part.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => document.querySelector('.request-cap input')?.disabled === false);
  assert.deepEqual(await part.locator('input:visible').evaluateAll((all) => all.map((i) => i.name)), ['request-cap-admins', 'request-cap-leads', 'request-cap-collaborators']);
  assert.equal(await part.locator('button.request-cap-undo').isHidden(), true);
  await part.screenshot({ path: `${out}/1-none.png` });
  await type('leads', '20');
  await says('Saved: 20 a day for Team leads.');
  await type('collaborators', '5');
  await says('Saved: 5 a day for Collaborators.');
  await type('collaborators', '0');
  await says('Pick a number from 1 to 10000, or leave it empty for no limit.');
  await page.locator('.settings .autonomy').screenshot({ path: `${out}/2-by-role.png` });
  await again();
  await page.waitForFunction(() => document.querySelector('input[name="request-cap-leads"]')?.value === '20');
  assert.equal(await box('collaborators').inputValue(), '5');
  await type('collaborators', '');
  await says('Saved: no limit for Collaborators.');
  await part.locator('button.request-cap-undo').click();
  await says('Undone.');
  assert.equal(await box('collaborators').inputValue(), '5');
  // One saved before each role had its own.
  await page.evaluate(() => {
    const k = Object.keys(localStorage).find((x) => x.startsWith('yoke-mock-request-cap-'));
    localStorage.setItem(k, JSON.stringify([{ before: {}, after: { per_day: 50 } }]));
  });
  await again();
  await page.waitForFunction(() => document.querySelector('input[name="request-cap-per_day"]')?.value === '50');
  await part.scrollIntoViewIfNeeded();
  await part.screenshot({ path: `${out}/3-together.png` });
  await page.setViewportSize({ width: 700, height: 800 });
  await part.scrollIntoViewIfNeeded();
  assert.ok(await part.evaluate((el) => el.scrollWidth <= el.clientWidth), 'nothing runs past its edge');
  await part.screenshot({ path: `${out}/4-narrow.png` });
  await type('per_day', '');
  await says('Saved: no limit for everyone together.');
  assert.equal(await box('per_day').isHidden(), true);
  // A read that fails says so and offers nothing to change; the next one that works recovers.
  await page.evaluate(() => localStorage.setItem('yoke-mock-request-cap-broken', '1'));
  await again();
  await says("Couldn't read these limits");
  assert.equal(await box('admins').isDisabled(), true);
  await page.evaluate(() => localStorage.removeItem('yoke-mock-request-cap-broken'));
  await again();
  await page.waitForFunction(() => document.querySelector('.request-cap input')?.disabled === false);
  assert.deepEqual(errors, []);
  await page.close();
  const guest = await open('?mode=guest&relay=up');
  await guest.page.locator('main').first().waitFor({ timeout: 15000 });
  await guest.page.waitForTimeout(1000);
  assert.equal(await guest.page.locator('.request-cap:visible').count(), 0, 'a guest can change no limit');
  assert.deepEqual(guest.errors, []);
  await guest.page.close();
  console.log('request cap: OK');
} finally {
  await browser.close();
}
