// Headless check of the composer's @ menu: the groups a bare @ opens, in order, typing that narrows
// every group and hides the empty ones, "N more", and picking by keyboard and by click.
//   python3 scripts/check-ui.py -- node dev/mentionMenu.check.mjs OUT_DIR
// Add `--base origin/main` before the `--` for before shots (the old flat list).
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { join } from 'node:path';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const ORDER = ['People', 'Agents', 'Chats', 'Epics', 'Tasks', 'Library', 'Memories', 'Projects'];
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
check: try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?members=3&photos&calm&silent&relay=up&library=demo`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const text = page.locator('.vc-box .vc-text');
  await text.waitFor();
  await page.waitForTimeout(1500);
  const shot = async (name) => {
    const path = join(out, `${tag}-${name}.png`);
    await page.screenshot({ path });
    console.log('shot', path);
  };
  const groups = () => page.locator('.mentions .mention-group-title').allTextContents();
  const rows = () => page.locator('.mentions [role="option"]').allTextContents();

  // Open: a bare @.
  await text.click();
  await text.pressSequentially('@');
  await page.waitForTimeout(600);
  const open = tag === 'after' ? await groups() : [];
  console.log('groups for @:', JSON.stringify(open));
  console.log('rows for @:', JSON.stringify(await rows()));
  await shot('1-open');
  if (tag === 'before') break check;
  assert.deepEqual(open, ORDER.filter((g) => open.includes(g)), 'groups keep their order');
  for (const g of ORDER) assert.ok(open.includes(g), `${g} shows real items on a bare @`);
  assert.ok((await rows()).some((r) => / more$/.test(r)), 'a long group ends in "N more"');
  // The last groups, scrolled into view.
  await page.locator('.mentions').evaluate((e) => { e.scrollTop = e.scrollHeight; });
  await shot('1b-open-bottom');
  await page.locator('.mentions').evaluate((e) => { e.scrollTop = 0; });

  // "N more" by click opens the rest of its group.
  const more = page.locator('.mentions .mention-more').first();
  const before = (await rows()).length;
  await more.dispatchEvent('mousedown');
  await page.waitForTimeout(200);
  assert.ok((await rows()).length > before, '"N more" shows the rest');
  await shot('2-more-opened');

  // Filtered: one word narrows every group; groups left empty hide.
  const library = (await page.locator('.mentions .mention-row[data-kind="library"] b').allTextContents())[0];
  const word = library.split(/\s+/)[0];
  await text.pressSequentially(word.toLowerCase());
  await page.waitForTimeout(300);
  const narrowed = await groups();
  console.log(`groups for @${word.toLowerCase()}:`, JSON.stringify(narrowed), JSON.stringify(await rows()));
  assert.ok(narrowed.includes('Library') && narrowed.length < open.length, 'typing hides the groups with no match');
  await shot('3-filtered');

  // Keyboard: Down moves across groups, Enter picks; a Library pick writes its reference.
  await text.press('ControlOrMeta+a');
  await text.press('Backspace');
  await text.pressSequentially(`see @${word.toLowerCase()}`);
  await page.waitForTimeout(300);
  await page.locator('.mentions .mention-row[data-kind="library"]').first().waitFor();
  for (let i = 0; (await page.locator('.mentions [aria-selected="true"]').getAttribute('data-kind')) !== 'library'; i++) {
    assert.ok(i < 60, 'Down reaches the Library row');
    await page.keyboard.press('ArrowDown');
  }
  assert.ok(await page.locator('.mentions').isVisible(), 'the menu is open when Enter is pressed');
  await page.keyboard.press('Enter');
  const value = await text.evaluate((e) => e.value);
  console.log('after Enter:', JSON.stringify(value));
  assert.match(value, /^see lib-[0-9A-Z]{26} $/);
  assert.ok(await page.locator('.mentions').isHidden(), 'picking closes the menu');

  // Click picks too; Esc closes.
  await text.pressSequentially('and @');
  await page.waitForTimeout(300);
  await page.locator('.mentions .mention-row[data-kind="tasks"]').first().dispatchEvent('mousedown');
  await page.waitForTimeout(200);
  assert.equal(await page.locator('.task-mentions .bead-pill').count(), 1, 'a picked task shows as a pill');
  await text.pressSequentially('@');
  await page.waitForTimeout(200);
  assert.ok(await page.locator('.mentions').isVisible());
  await page.keyboard.press('Escape');
  assert.ok(await page.locator('.mentions').isHidden(), 'Esc closes the menu');

  // A picked chat is written by name, and the sent message's name shows that chat.
  await page.getByRole('button', { name: 'Add a channel' }).click();
  await page.getByRole('textbox', { name: 'Channel name' }).fill('Design review');
  await page.locator('.channel-form').getByRole('button', { name: 'Add', exact: true }).click();
  await page.locator('.channel-row.current', { hasText: 'Design review' }).waitFor();
  await page.locator('.channel-row', { hasText: 'General' }).click();
  await text.press('ControlOrMeta+a');
  await text.press('Backspace');
  await text.pressSequentially('notes are in @desi');
  await page.locator('.mentions .mention-row[data-kind="chats"]', { hasText: '#Design-review' }).click();
  assert.equal(await text.evaluate((e) => e.value), 'notes are in #Design-review ');
  await page.keyboard.press('Enter');
  const named = page.locator('.bubble .channel-mention', { hasText: '#Design-review' });
  await named.waitFor();
  await shot('6-chat-pill');
  await named.click();
  await page.locator('.channel-row.current', { hasText: 'Design review' }).waitFor();
  await page.locator('.channel-row', { hasText: 'General' }).click();

  // Empty: nothing matches anywhere, so no menu at all.
  await text.pressSequentially('@zzqx');
  await page.waitForTimeout(200);
  assert.ok(await page.locator('.mentions').isHidden(), 'no groups, no menu');
  await shot('4-no-match');
  assert.deepEqual(errors, []);

  // A guest, as the web app's people are: the room's people, agents, tasks and Library, and no
  // host-only memories or other projects.
  const guest = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  guest.on('pageerror', (e) => errors.push(e.message));
  await guest.goto(`${process.env.YOKE_MOCK_URL}?mode=guest&calm&silent&library=demo`);
  await guest.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const guestText = guest.locator('.vc-box .vc-text');
  await guestText.waitFor();
  await guest.waitForTimeout(1500);
  await guestText.click();
  await guestText.pressSequentially('@');
  await guest.waitForTimeout(600);
  const guestGroups = await guest.locator('.mentions .mention-group-title').allTextContents();
  console.log('guest groups for @:', JSON.stringify(guestGroups));
  assert.deepEqual(guestGroups, ORDER.filter((g) => guestGroups.includes(g)), 'a guest sees the groups in the same order');
  assert.ok(!guestGroups.includes('Memories') && !guestGroups.includes('Projects'));
  await guest.screenshot({ path: join(out, `${tag}-5-guest.png`) });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
