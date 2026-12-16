// Headless check of keeping chat in the Library: the icon on a sent picture's thumbnail and the
// one among an agent reply's controls each add an item; the Library page lists the picture.
//   python3 scripts/check-ui.py -- node dev/keepInLibrary.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?attach&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const box = page.locator('.vc-box');
  await box.locator('.attach-tile').nth(1).waitFor({ timeout: 10000 });
  // The composer's own thumbnails have nothing to keep yet.
  assert.equal(await box.locator('.lib-keep').count(), 0);
  await box.locator('textarea').fill('Here is the review deck and what I see on screen.');
  await box.locator('textarea').press('Enter');
  const sent = page.locator('.msg.me').last();
  const tile = sent.locator('.attach-strip.sent .attach-tile').first();
  await tile.waitFor({ timeout: 10000 });
  await tile.hover();
  const keep = tile.locator('.attach-actions-slot .lib-keep');
  await keep.waitFor();
  assert.match(await keep.getAttribute('aria-label'), /^Keep .+ in the Library$/);
  await sent.screenshot({ path: `${out}/1-keep-on-a-sent-picture.png` });
  await keep.click();
  await page.getByText(/^Kept .+ in the Library\.$/).first().waitFor();

  // The kept picture is in the Library.
  const openLibrary = async () => {
    await page.locator('nav').getByRole('button', { name: 'Library' }).first().click();
    await page.locator('.lib-item').first().waitFor({ timeout: 10000 }).catch(async (e) => { await page.screenshot({ path: `${out}/fail.png` }); throw e; });
    return page.locator('.lib-item .lib-name').allTextContents();
  };
  const name = (await keep.getAttribute('aria-label')).replace(/^Keep (.+) in the Library$/, '$1');
  assert.ok((await openLibrary()).includes(name), `${name} in the Library`);
  await page.screenshot({ path: `${out}/3-library-has-the-picture.png` });

  // An agent's reply, in the demo thread: the icon sits with Copy and More.
  await page.goto(`${process.env.YOKE_MOCK_URL}?agentnames&silent&signedin=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  // The app reopens the view it was on: back to the chat.
  await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
  const keepReply = page.locator('.who button[aria-label="Keep in the Library"]').first();
  await keepReply.waitFor({ state: 'attached', timeout: 15000 });
  const who = keepReply.locator('xpath=ancestor::div[contains(@class,"who")][1]');
  await who.hover();
  assert.equal(await who.locator('button[aria-label="Copy message"]').count(), 1, 'with Copy');
  await who.screenshot({ path: `${out}/2-keep-beside-copy.png` });
  await keepReply.click();
  const toast = page.getByText(/^Kept .+ in the Library\.$/).first();
  await toast.waitFor();
  const replyTitle = (await toast.textContent()).replace(/^Kept (.+) in the Library\.$/, '$1');
  // Titled by the reply's first line. (This demo thread's Library can't be listed in the mock.)
  assert.equal(replyTitle, 'The map is ready for a look. Cedar is checking the tests.');
  await page.screenshot({ path: `${out}/3-kept-a-reply.png` });
  console.log('kept', name, '|', replyTitle);
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
