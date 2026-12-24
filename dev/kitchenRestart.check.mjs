// Headless check of a project whose kitchen went down on its own (a Mac restart): the agents panel
// says its agents are starting again, or that Yoke couldn't, with Try again and kitchen's error
// only under Details; Try again brings the agents back. The same for another Mac's agents, by its name.
//   python3 scripts/check-ui.py -- node dev/kitchenRestart.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const errors = [];
  const open = async (flag, first = '.remote-cook-list') => {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 })).newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?restart=${flag}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    // The other Mac's agents under the note, read before any picture is taken.
    await page.locator(first).first().waitFor();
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
  // A redraw leaves Details open, and says nothing again.
  const said = failed.locator('.restart-live p');
  assert.deepEqual(await said.allTextContents(), ["Yoke couldn't start this project's agents again."]);
  const [oldBox, oldSaid] = [await box.elementHandle(), await said.elementHandle()];
  await failed.evaluate(async () => (await import('/src/app.ts')).render());
  assert.deepEqual([await oldBox.evaluate((x) => x.isConnected), await oldSaid.evaluate((x) => x.isConnected)], [false, true]);
  assert.equal(await box.locator('.restart-details p').isVisible(), true);
  assert.equal(await box.getAttribute('role'), null);
  await panel(failed).screenshot({ path: `${out}/restart-failed-details.png`, animations: 'disabled' });

  await box.locator('button.restart-retry').click();
  await failed.locator('.restart-failed').waitFor({ state: 'detached' });
  assert.equal(await said.count(), 0);
  await failed.locator('.agents li, ul.agents').first().waitFor();
  await failed.screenshot({ path: `${out}/restart-retried.png`, animations: 'disabled' });

  const macStarting = await open('mac-starting', '.remote-cooks .restart-note');
  const agents = (page) => page.locator('.remote-cooks').first().locator('xpath=ancestor::*[contains(@class,"agents-panel") or contains(@class,"panel")][1]');
  assert.equal((await macStarting.locator('.remote-cooks .restart-note').textContent()).trim(), 'Agents on imac are starting again.');
  assert.doesNotMatch(await agents(macStarting).innerText(), /No Concierge in swarm|Couldn't read agents/);
  await agents(macStarting).screenshot({ path: `${out}/mac-starting.png`, animations: 'disabled' });
  const macFailed = await open('mac-failed', '.remote-cooks .restart-failed');
  assert.ok((await macFailed.locator('.remote-cooks .restart-failed').innerText()).startsWith("Yoke couldn't start the agents on imac again."));
  await agents(macFailed).screenshot({ path: `${out}/mac-failed.png`, animations: 'disabled' });
  await macFailed.locator('.remote-cooks button.restart-retry').click();
  await macFailed.locator('.restart-failed').waitFor({ state: 'detached' });
  await macFailed.locator('.remote-cook-list').first().waitFor();
  assert.deepEqual(errors, []);
  console.log('kitchen restart check passed');
} finally {
  await browser.close();
}
