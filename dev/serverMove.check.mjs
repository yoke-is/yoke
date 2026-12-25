// Headless check: Project details offers the move to a project server, asks first naming what can't be
// undone, says when it failed, and shows nothing when the project can't move.
//   python3 scripts/check-ui.py -- node dev/serverMove.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const errors = [];
const open = async (query) => {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 })).newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?relay=up&signedin${query}`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  // A redraw as the page loads can undo the first press, so press until it stays open.
  const details = page.locator('details.project-facts');
  for (let i = 0; i < 5; i++) {
    if (!(await details.evaluate((d) => d.open))) await details.locator('summary').click();
    await page.waitForTimeout(200);
  }
  assert.ok(await details.evaluate((d) => d.open), 'Project details is open');
  return { page, row: page.locator('.facts dt:has-text("Project server") + dd') };
};
try {
  const plain = await open('');
  await plain.page.waitForTimeout(500);
  assert.equal(await plain.row.count(), 0, 'nothing shows when the project can\'t move');

  const { page, row } = await open('&servermove');
  await row.waitFor();
  await page.locator('.project-facts').screenshot({ path: `${out}/move-offered.png` });
  const press = page.locator('button.server-move');
  await press.click();
  const dialog = page.locator('dialog.confirm-dialog');
  await dialog.waitFor();
  await page.screenshot({ path: `${out}/move-asks.png` });
  assert.match(await dialog.textContent(), /This can't be undone\./);
  assert.match(await dialog.textContent(), /The 2 people you let in stop seeing/);
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Cancel', 'Cancel has the focus');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  assert.equal(await press.textContent(), 'Move to a project server', 'Cancel moves nothing');
  await press.click();
  await dialog.getByRole('button', { name: 'Move it for good' }).click();
  await page.locator('button.server-move:disabled', { hasText: 'Moving…' }).waitFor();
  await page.locator('dd', { hasText: 'DROdio moved it on' }).waitFor();
  assert.equal(await press.count(), 0, 'a moved project has nothing to press');
  await page.locator('.project-facts').screenshot({ path: `${out}/moved.png` });

  const fails = await open('&servermove=fails');
  await fails.page.locator('button.server-move').click();
  await fails.page.getByRole('button', { name: 'Move it for good' }).click();
  await fails.row.locator('[role=alert]').waitFor();
  assert.match(await fails.row.textContent(), /can't reach the project server/);
  await fails.page.locator('.project-facts').screenshot({ path: `${out}/move-failed.png` });

  const unsure = await open('&servermove=unfinished');
  await unsure.page.locator('button.server-move', { hasText: 'Finish the move' }).waitFor();

  const shared = await open('&servermove=shared');
  await shared.page.locator('button.server-move').click();
  const no = shared.page.locator('dialog.confirm-dialog');
  await no.waitFor();
  assert.match(await no.textContent(), /can't move to a project server yet.*Blue uses the same bd/);
  await shared.page.screenshot({ path: `${out}/move-refused.png` });
  assert.deepEqual(await no.locator('.confirm-dialog-actions button').allTextContents(), ['Close'], 'there is nothing to agree to');
  assert.equal(await shared.page.evaluate(() => document.activeElement?.textContent), 'Close', 'Close has the focus');
  await no.locator('.confirm-dialog-actions button').click();
  assert.equal(await shared.page.locator('button.server-move').textContent(), 'Move to a project server', 'Close moves nothing');

  const unreadable = await open('&servermove=unreadable');
  await unreadable.row.waitFor();
  assert.match(await unreadable.row.textContent(), /can't read its record of whether this project moved/);
  assert.equal(await unreadable.page.locator('button.server-move').count(), 0, 'nothing to press');
  await unreadable.page.locator('.project-facts').screenshot({ path: `${out}/move-unreadable.png` });

  // Opened while everything is stopped, it is asked for again on Resume, with the details still open.
  const stopped = await open('&servermove&stopped');
  await stopped.page.waitForTimeout(500);
  assert.equal(await stopped.row.count(), 0, 'nothing is offered before the server has said who made the project');
  await stopped.page.getByRole('button', { name: 'Resume', exact: true }).first().click();
  await stopped.row.waitFor();
  assert.equal(await stopped.page.getByRole('button', { name: 'Resume', exact: true }).count(), 0, 'drawing the row stops nothing');
  assert.deepEqual(errors, []);
  console.log('server move check: ok');
} finally {
  await browser.close();
}
