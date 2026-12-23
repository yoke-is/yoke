// Headless check of Settings' Shared projects when Yoke's server can't be read: it says it is trying
// again, then offers Try again, keeps the last list, and says when a Stop sharing got no answer.
//   python3 scripts/check-ui.py -- node dev/sharedProjectsRetry.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { openSettings } from './settings.mjs';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.clock.install();
  const section = page.locator('section.room-list');
  const open = async (flags) => {
    await page.goto(`${process.env.YOKE_MOCK_URL}?update=none&${flags}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await openSettings(page);
    await section.scrollIntoViewIfNeeded();
  };
  const shot = (name) => section.screenshot({ path: `${out}/shared-projects-${name}.png` });
  const stopSharing = async () => {
    await section.getByRole('button', { name: 'Stop sharing…' }).first().click();
    await section.getByRole('button', { name: 'Stop sharing', exact: true }).click();
  };
  const again = section.getByRole('button', { name: 'Try again' });

  await open('sharedlist=down');
  await section.getByText('Trying again…').waitFor();
  assert.equal(await again.count(), 0);
  await shot('1-trying');
  // Past every try it makes by itself.
  for (let i = 0; i < 4; i++) await page.clock.runFor(16_000);
  await again.waitFor();
  assert.equal(await section.getByText('Trying again…').count(), 0);
  await shot('2-try-again');

  await open('sharedlist=once');
  await section.locator('li').first().waitFor();
  const listed = await section.locator('li').count();
  assert.equal(listed, 5);
  await stopSharing();
  await section.getByText('This list may be out of date.').waitFor();
  assert.equal(await section.locator('li').count(), listed - 1);
  await shot('3-old-list-kept');

  await open('sharedlist=once&stopsharing=lost');
  await section.locator('li').first().waitFor();
  await stopSharing();
  await section.getByText("Yoke couldn't confirm whether Yoke stopped being shared.").waitFor();
  assert.equal(await section.locator('li').count(), listed);
  await shot('4-stop-unconfirmed');

  await open('stopsharing=lost');
  await section.locator('li').first().waitFor();
  await stopSharing();
  await section.getByText("Yoke is still listed as shared, so Stop sharing hasn't gone through.").waitFor();
  await shot('5-stop-did-not-go-through');

  assert.deepEqual(errors, []);
  console.log('Shared projects screenshots in', out);
} finally {
  await browser.close();
}
