// Headless check of a project whose kitchen went down on its own (a Mac restart): the agents panel
// says its agents are starting again, or that Yoke couldn't, with Try again and kitchen's error
// only under Details; Try again brings the agents back.
//   python3 scripts/check-ui.py -- node dev/kitchenRestart.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const errors = [];
  const open = async (flag) => {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 })).newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?restart=${flag}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    // The other Mac's agents under the note, read before any picture is taken.
    await page.locator('.remote-cook-list').first().waitFor();
    return page;
  };
  const panel = (page) => page.locator('.restart-note, .restart-failed').first().locator('xpath=ancestor::*[contains(@class,"agents-panel") or contains(@class,"panel")][1]');

  const starting = await open('starting');
  const note = starting.locator('.restart-note');
  await note.waitFor();
  assert.equal((await note.textContent()).trim(), "This project's agents are starting again.");
  assert.equal(await starting.locator('text=supervisor unavailable').count(), 0);
  await panel(starting).screenshot({ path: `${out}/restart-starting.png`, animations: 'disabled' });

  const failed = await open('failed');
  const box = failed.locator('.restart-failed');
  await box.waitFor();
  const text = await box.innerText();
  assert.ok(text.startsWith("Yoke couldn't start this project's agents again."), text);
  // Kitchen's own words stay under Details until opened.
  assert.equal(await box.locator('.restart-details p').isVisible(), false);
  await panel(failed).screenshot({ path: `${out}/restart-failed.png`, animations: 'disabled' });
  await box.locator('.restart-details summary').click();
  assert.ok((await box.locator('.restart-details p').innerText()).includes('Claude is not logged in'));
  await panel(failed).screenshot({ path: `${out}/restart-failed-details.png`, animations: 'disabled' });

  await box.locator('button.restart-retry').click();
  await failed.locator('.restart-failed').waitFor({ state: 'detached' });
  await failed.locator('.agents li, ul.agents').first().waitFor();
  await failed.screenshot({ path: `${out}/restart-retried.png`, animations: 'disabled' });
  assert.deepEqual(errors, []);
  console.log('kitchen restart check passed');
} finally {
  await browser.close();
}
