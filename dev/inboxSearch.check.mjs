// Headless check of searching the Inbox: its search field shows only the items holding every word
// typed, Show all brings back the rest, and ⌘K ends each search with Search the Inbox.
//   python3 scripts/check-ui.py -- node dev/inboxSearch.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';

const out = process.argv[2] ?? '.';
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?hands&needs=2`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('nav.side').waitFor();
  await page.locator('nav.side').getByRole('button', { name: /^Inbox/ }).click();
  const field = page.getByRole('searchbox', { name: 'Search the Inbox' });
  await field.waitFor();
  const hands = page.locator(".inbox section[aria-label='Only you can do']");
  // Closed by the person: a search that finds something in it opens it.
  await hands.locator('[data-hands-id]').first().waitFor();
  await hands.locator('.needs-toggle').click();
  await hands.locator('[data-hands-id]').first().waitFor({ state: 'hidden' });
  await page.screenshot({ path: `${out}/1-inbox.png`, fullPage: true });
  const visible = () => page.locator('.inbox section:not([hidden])').evaluateAll((s) => s.map((x) => x.getAttribute('aria-label')));
  const before = await visible();

  await field.pressSequentially('signing');
  const note = page.locator('.inbox-search-note');
  await note.waitFor();
  assert.match(await note.textContent(), /^\d+ of \d+ items? match(es)? “signing”\. Show all$/);
  assert.deepEqual(await visible(), ['Only you can do'], 'only the section holding the word stays');
  await hands.locator('[data-hands-id]').first().waitFor();
  // Polling redraws keep the field, its words and the caret.
  await page.waitForTimeout(1500);
  assert.equal(await field.inputValue(), 'signing');
  assert.equal(await field.evaluate((el) => el === document.activeElement), true);
  await page.screenshot({ path: `${out}/2-searched.png`, fullPage: true });

  await note.getByRole('button', { name: 'Show all' }).click();
  await note.waitFor({ state: 'detached' });
  assert.equal(await field.inputValue(), '');
  assert.deepEqual(await visible(), before, 'Show all brings every section back');

  await page.keyboard.press('Meta+k');
  const palette = page.getByRole('combobox', { name: 'Search commands' });
  await palette.pressSequentially('signing');
  const row = page.locator('[aria-label="Inbox"] .command-option');
  await row.waitFor();
  assert.equal(await row.textContent(), 'Search the Inbox for “signing”Show all that match');
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${out}/3-command-k.png` });
  await row.click();
  await note.waitFor();
  assert.equal(await field.inputValue(), 'signing');
  assert.deepEqual(await visible(), ['Only you can do']);
  await page.screenshot({ path: `${out}/4-from-command-k.png`, fullPage: true });
  // With the app's own Escape handling: the first press clears the search and the Inbox stays.
  await field.focus();
  await page.keyboard.press('Escape');
  await note.waitFor({ state: 'detached' });
  assert.equal(await field.inputValue(), '');
  assert.equal(await page.locator('main.inbox').count(), 1, 'Escape with a search typed keeps the Inbox open');
  // A search that finds nothing says so, never that nothing needs you.
  await field.pressSequentially('zebra');
  await note.waitFor();
  assert.equal(await note.textContent(), 'Nothing in the Inbox matches “zebra”. Show all');
  assert.deepEqual(await visible(), []);
  assert.equal(await page.locator('main.inbox .inbox-empty').count(), 0);
  await page.screenshot({ path: `${out}/5-no-match.png`, fullPage: true });
  assert.deepEqual(errors, []);
  console.log('ok inbox search');
} finally { await browser.close(); }
