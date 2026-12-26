// Headless check of keeping chat in the Library: the picture's own control saves the file, and
// message menus save the words. The Library page lists the saved items.
//   python3 scripts/check-ui.py -- node dev/keepInLibrary.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { openReplies } from './threadFixture.mjs';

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
  await box.locator('.vc-text').fill('Here is the review deck and what I see on screen.');
  await box.locator('.vc-text').press('Enter');
  const sent = page.locator('.msg.me').last();
  const tile = sent.locator('.attach-strip.sent .attach-tile').first();
  await tile.waitFor({ timeout: 10000 });
  await tile.hover();
  const keep = tile.locator('.attach-actions-slot .lib-keep');
  await keep.waitFor();
  assert.match(await keep.getAttribute('aria-label'), /^Keep .+ in the Library$/);
  // Of the page, not the message: the chat may redraw it while an element's screenshot waits on it.
  await page.screenshot({ path: `${out}/1-keep-on-a-sent-picture.png`, clip: await sent.boundingBox() });
  await keep.click();
  await page.getByText(/^Kept .+ in the Library\.$/).first().waitFor();

  const name = (await keep.getAttribute('aria-label')).replace(/^Keep (.+) in the Library$/, '$1');
  await sent.locator('.msg-menu > summary').click();
  await sent.getByRole('menuitem', { name: 'Add to Library', exact: true }).click({ timeout: 8000 });
  const sentTitle = 'Here is the review deck and what I see on screen.';
  await page.getByText(`Kept ${sentTitle} in the Library.`, { exact: true }).waitFor();

  // The kept picture and message are in the Library.
  const openLibrary = async () => {
    await page.locator('nav').getByRole('button', { name: 'Library' }).first().click();
    await page.locator('.lib-item').first().waitFor({ timeout: 10000 }).catch(async (e) => { await page.screenshot({ path: `${out}/fail.png` }); throw e; });
    return page.locator('.lib-item .lib-name').allTextContents();
  };
  const kept = await openLibrary();
  assert.ok(kept.includes(name), `${name} in the Library`);
  assert.ok(kept.includes(sentTitle), `${sentTitle} in the Library`);
  await page.screenshot({ path: `${out}/3-library-has-the-picture.png` });

  // An agent reply uses the same menu action and the same icon as Library in the sidebar.
  await page.goto(`${process.env.YOKE_MOCK_URL}?agentnames&silent&signedin=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  // The app reopens the view it was on: back to the chat.
  await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
  const reply = (await openReplies(page, 'The map is ready for a look.')).locator('.msg:has(> .reply-body)').first();
  assert.equal(await reply.locator('.reply-keep').count(), 0, 'the standalone control is gone');
  await reply.locator('.msg-menu > summary').click();
  const add = reply.getByRole('menuitem', { name: 'Add to Library', exact: true });
  const sidebarIcon = page.locator('nav.side').getByRole('button', { name: 'Library', exact: true }).locator('svg');
  assert.equal(await add.locator('svg').innerHTML(), await sidebarIcon.innerHTML());
  assert.equal(await add.locator('svg').getAttribute('width'), '14');
  await page.screenshot({ path: `${out}/2-add-to-library-menu.png` });
  await add.click();
  assert.equal(await reply.locator('.msg-menu[open]').count(), 0, 'selecting the action closes More');
  const toast = page.getByText(/^Kept .+ in the Library\.$/).first();
  await toast.waitFor();
  const replyTitle = (await toast.textContent()).replace(/^Kept (.+) in the Library\.$/, '$1');
  // Titled by the reply's first line. (This demo thread's Library can't be listed in the mock.)
  assert.equal(replyTitle, 'The map is ready for a look. Cedar is checking the tests.');
  await page.screenshot({ path: `${out}/3-kept-a-reply.png` });
  console.log('kept', name, '|', replyTitle);

  // Everyone in the project sees the Library, so a message stops offering it once its channel is private.
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&calm=1&members=3&demochannels&relay=up`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('.channel-row[data-channel="c-launch"]').click();
  // Answered, so the chat keeps its row between redraws.
  await page.evaluate(async () => (await import('/src/app.ts')).call('chat_record', { id: '01SEEDLOCAL', event: { type: 'reply', id: '01MSGLAUNCH1', at: Date.now(), file: 'l.md', seq: null, is_final: true, text: 'Drafted.' } }));
  await page.locator('.thread').getByText('1 reply').waitFor();
  const said = page.locator('.thread [data-msg="01MSGLAUNCH1"]');
  const menu = said.locator('.msg-menu');
  const offered = async () => {
    await said.hover();
    await menu.locator('summary').click();
    await said.getByRole('menuitem').first().waitFor();
    const n = await said.getByRole('menuitem', { name: 'Add to Library', exact: true }).count();
    await menu.locator('summary').click();
    return n;
  };
  assert.equal(await offered(), 1);
  await page.locator('.channel-settings').click();
  const settings = page.locator('.channel-settings-panel');
  await settings.locator('.channel-access-private').click();
  await settings.locator('.channel-person').first().check();
  await settings.locator('.channel-settings-save').click();
  await page.locator('.channel-row[data-channel="c-launch"] .channel-people').waitFor();
  assert.equal(await offered(), 0);
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
