// Headless check of Link a device in the mock, on both Macs: Join's and Settings' way in, the code,
// a name kept while the window redraws, each kind of row, a link that ran out, and one that finished.
//   python3 scripts/check-ui.py -- node dev/linkDevice.check.mjs OUT_DIR   (ENGINE=webkit for WebKit)
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { openSettings } from './settings.mjs';

const out = process.argv[2] ?? '.';
const browser = process.env.ENGINE === 'webkit' ? await webkit.launch({ headless: true })
  : await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => { if (!/beads\.local\.json.*access control/.test(e.message)) errors.push(e.message); });
  const open = async (query) => {
    await page.goto(`${process.env.YOKE_MOCK_URL}?update=none&signedin&${query}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  };
  const dialog = page.locator('dialog.link-device');
  const press = (name) => dialog.getByRole('button', { name, exact: true }).click();
  const shot = (name) => dialog.screenshot({ path: `${out}/link-${name}.png` });
  /** Everything in the window fits its width. */
  const fits = async (what) => assert.deepEqual(await dialog.evaluate((d) => [d, ...d.querySelectorAll('*')]
    .filter((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== 'inline').map((e) => e.className || e.tagName)), [], what);
  const show = (rows, more = {}) => page.evaluate(([r, m]) => window.__link.show(r, m), [rows, more]);

  // The new Mac, from Join.
  await open('mode=fresh&relay=up&link');
  await page.locator('.link-this-mac').waitFor();
  await page.screenshot({ path: `${out}/link-0-first-screen.png` });
  await page.locator('.link-this-mac').click();
  await dialog.getByText('Waiting for your other Mac').waitFor();
  await shot('1-new-waiting');
  const code = dialog.locator('output');
  await code.waitFor();
  assert.equal(await code.textContent(), '402 917');
  assert.match(await dialog.ariaSnapshot(), /Code 4 0 2 9 1 7/);
  assert.equal(await dialog.locator('input').count(), 0, 'only the old Mac names the new one');
  await fits('the code');
  await shot('2-new-code');
  await press('Confirm');
  await dialog.getByText('press Confirm there too').waitFor();
  await page.evaluate(() => { window.__link.turn++; });
  assert.equal(await code.textContent(), '402 917', 'the code stays until the other Mac confirms');
  await fits('the code once confirmed');
  await shot('2b-new-confirmed');
  await page.keyboard.press('Escape');
  assert.equal(await dialog.count(), 1, 'Escape stops nothing once it is confirmed');
  const long = 'The quarterly planning and customer research project for the northern region';
  await show([
    { name: 'Orchard', state: 'copied', chunks: null }, { name: long, state: 'copying', chunks: [3, 8] },
    { name: 'Field notes', state: 'held', chunks: null }, { name: null, state: 'waiting', chunks: null },
    { name: 'Harbor website', state: 'failed', chunks: null }, { name: 'Lantern', state: 'ask_host', chunks: null },
  ]);
  await dialog.getByText('Copying, 3 of 8').waitFor();
  assert.equal(await dialog.locator('.link-device-count').textContent(), '1 of 6 projects copied');
  assert.equal(await dialog.getByRole('button', { name: 'Try again' }).count(), 1);
  await fits('the rows');
  await shot('3-new-copying');
  await press('Try again');
  await dialog.getByText('2 of 6 projects copied').waitFor();
  await show([{ name: 'Orchard', state: 'copied', chunks: null }, { name: 'Harbor website', state: 'waiting', chunks: null }], { over: 'expired', link_again: true });
  await dialog.getByRole('button', { name: 'Link again' }).waitFor();
  assert.deepEqual(await dialog.locator('li').allTextContents(), ['OrchardCopied', 'Harbor websiteNot copied']);
  await shot('4-new-ran-out');
  await press('Link again');
  await dialog.getByText('Waiting for your other Mac').waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });

  // The old Mac, from Settings.
  await open('link');
  await openSettings(page);
  const section = page.locator('section.devices-section');
  await section.scrollIntoViewIfNeeded();
  await section.screenshot({ path: `${out}/link-5-settings.png` });
  await section.getByRole('button', { name: 'Link a device' }).click();
  await code.waitFor();
  const name = dialog.getByRole('textbox', { name: /Name for your new Mac/ });
  await name.fill('');
  await press('Confirm');
  await dialog.getByText('Give your new Mac a name.').waitFor();
  // A redraw while the name is typed keeps the words, the focus and the caret.
  await name.pressSequentially('Studio Mac');
  await page.keyboard.press('ArrowLeft');
  await page.evaluate(() => { window.__link.view = { ...window.__link.view, waiting: true }; });
  await page.waitForTimeout(1500);
  assert.deepEqual(await name.evaluate((n) => [n.value, document.activeElement === n, n.selectionStart]), ['Studio Mac', true, 9]);
  assert.equal(await dialog.getByRole('alert').count(), 0, 'typing a name clears the ask for one');
  await fits('the name');
  await shot('6-old-code');
  await press('Confirm');
  await dialog.getByText('Your Macs are linked').waitFor();
  assert.equal(await dialog.getByRole('button', { name: 'Link again' }).count(), 0);
  await shot('7-old-linked');
  await dialog.locator('.link-device-actions').getByRole('button', { name: 'Close' }).click();
  assert.equal(await dialog.count(), 0);

  // Codes that differ.
  await section.getByRole('button', { name: 'Link a device' }).click();
  await code.waitFor();
  await press("They don't match");
  await dialog.getByText('Someone may be in the way').waitFor();
  await shot('8-mismatch');

  // A newer exchange ended the one whose code was up.
  await page.evaluate(() => window.__link.end('replaced', true));
  await dialog.getByText('The code changed').waitFor();
  await fits('the changed code');
  await shot('9-code-changed');

  // A Yoke that doesn't link devices offers neither way in.
  await open('');
  await openSettings(page);
  assert.equal(await page.locator('.devices-section').count(), 0);
  await open('mode=fresh&relay=up');
  assert.equal(await page.locator('.link-this-mac').count(), 0);

  assert.deepEqual(errors, []);
  console.log('Link a device: ok');
} finally {
  await browser.close();
}
