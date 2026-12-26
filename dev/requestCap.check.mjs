// Headless check of Project details' limit on requests from others per agent per day in the
// mock: no limit to start, unticking No limit waits for a number, a number saves at once and says
// what applies, No limit takes it away again, Undo puts the last one back, a bad number is
// refused, and a guest is offered no control.
//   python3 scripts/check-ui.py -- node dev/requestCap.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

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
  await page.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.startsWith('yoke-mock-request-cap')) localStorage.removeItem(k); });
  await page.reload();
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const prompt = page.locator('.update-prompt');
  if (await prompt.count()) await prompt.locator('button').first().click();
  const facts = page.locator('details.project-facts');
  await facts.waitFor({ timeout: 15000 });
  if (!(await facts.evaluate((d) => d.open))) await facts.locator('summary').click();
  const field = facts.locator('.request-cap');
  const limit = field.locator('input.request-cap-limit');
  const none = field.locator('input.request-cap-off');
  const help = field.locator('p.help').first();
  // The panel redraws on each poll; the field is kept across redraws, so the shot takes the
  // row it sits in, read again at the moment of the shot.
  const shot = async ({ path }) => {
    for (let i = 0; ; i++) {
      try {
        const box = await field.evaluate((el) => { const r = el.closest('dd').previousElementSibling.getBoundingClientRect(); const f = el.getBoundingClientRect(); return { x: Math.min(r.x, f.x) - 8, y: Math.min(r.y, f.y) - 8, width: Math.max(r.right, f.right) - Math.min(r.x, f.x) + 16, height: Math.max(r.bottom, f.bottom) - Math.min(r.y, f.y) + 16 }; });
        return await page.screenshot({ path, clip: box });
      } catch (e) {
        if (i >= 4) throw e;
      }
    }
  };
  await help.getByText("No limit: this project's agents take any number").waitFor();
  assert.equal(await none.isChecked(), true);
  assert.equal(await limit.isDisabled(), true);
  assert.equal(await limit.inputValue(), '');
  assert.equal(await field.locator('button.request-cap-undo').isHidden(), true);
  await field.scrollIntoViewIfNeeded();
  await shot({ path: `${out}/1-no-limit.png` });
  // Unticking No limit saves nothing yet: it asks for the number.
  await none.uncheck();
  await field.getByText('Type how many a day, then press Return.').waitFor();
  assert.equal(await limit.isDisabled(), false);
  assert.equal(await field.locator('button.request-cap-undo').isHidden(), true, 'nothing saved');
  await limit.fill('2');
  await limit.dispatchEvent('change');
  await help.getByText('takes 2 requests a day from other people').waitFor();
  await shot({ path: `${out}/2-two.png` });
  await none.check();
  await help.getByText('No limit: this project').waitFor();
  assert.equal(await limit.isDisabled(), true);
  await field.locator('button.request-cap-undo').click();
  await help.getByText('takes 2 requests a day').waitFor();
  assert.equal(await limit.isDisabled(), false);
  await limit.fill('0');
  await limit.dispatchEvent('change');
  await field.getByText('Pick a number from 1 to 10000, or No limit.').waitFor();
  await shot({ path: `${out}/3-refused.png` });
  // Saved per project: a reload reads it back.
  await page.reload();
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await facts.waitFor({ timeout: 15000 });
  if (!(await facts.evaluate((d) => d.open))) await facts.locator('summary').click();
  await help.getByText('takes 2 requests a day').waitFor();
  assert.equal(await limit.inputValue(), '2');
  // An emptied box saves nothing and says the saved limit stays.
  await limit.fill('');
  await limit.dispatchEvent('change');
  await field.getByText('The limit stays at 2 a day until you type another number or tick No limit.').waitFor();
  assert.equal(await limit.inputValue(), '2');
  // A limit changed elsewhere shows once the panel opens again.
  const project = await page.evaluate(() => Object.keys(localStorage).find((k) => k.startsWith('yoke-mock-request-cap-')).slice('yoke-mock-request-cap-'.length));
  await page.evaluate((p) => {
    const k = `yoke-mock-request-cap-${p}`;
    const log = JSON.parse(localStorage.getItem(k));
    log.push({ before: 2, after: 9 });
    localStorage.setItem(k, JSON.stringify(log));
  }, project);
  await facts.locator('summary').click();
  await facts.locator('summary').click();
  await help.getByText('takes 9 requests a day').waitFor();
  // A read that fails says so, and the field recovers on a later redraw once it can read.
  await page.evaluate(() => localStorage.setItem('yoke-mock-request-cap-broken', '1'));
  await page.reload();
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await facts.waitFor({ timeout: 15000 });
  if (!(await facts.evaluate((d) => d.open))) await facts.locator('summary').click();
  await field.getByText("Couldn't read this limit").waitFor();
  assert.equal(await none.isDisabled(), true);
  // Left open, untouched: only a redraw can read it again.
  await page.evaluate(() => localStorage.removeItem('yoke-mock-request-cap-broken'));
  await help.getByText('takes 9 requests a day').waitFor({ timeout: 20000 });
  assert.equal(await none.isDisabled(), false);
  assert.equal(await field.getByText("Couldn't read this limit").count(), 0);
  assert.deepEqual(errors, []);
  // Settings → Autonomy no longer has it.
  assert.equal(await page.locator('.settings .request-cap').count(), 0);
  await page.close();
  // A guest has no Project details, so no control.
  const guest = await open('?mode=guest&relay=up');
  await guest.page.locator('main').first().waitFor({ timeout: 15000 });
  await guest.page.waitForTimeout(1000);
  assert.equal(await guest.page.locator('.request-cap').count(), 0, 'a guest can change no limit');
  assert.deepEqual(guest.errors, []);
  await guest.page.close();
  console.log('request cap: OK');
} finally {
  await browser.close();
}
