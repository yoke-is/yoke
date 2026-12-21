// Headless check of "Mark answered" on Yoke's paused-agents note in the mock: the control, the
// note with Undo after it, and a reload that keeps the mark.
//   python3 scripts/check-ui.py -- node dev/markAnswered.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const open = async () => {
    await page.goto(`${process.env.YOKE_MOCK_URL}?agentpaused`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  };
  await open();
  const note = page.locator('[data-msg^="01AGENTPAUSED"]').first();
  await note.waitFor();
  await note.scrollIntoViewIfNeeded();
  const mark = page.locator('.mark-answered-row .mark-answered');
  await mark.waitFor();
  // Let the mock's other startup news land, so the count compared is the question's alone.
  await page.waitForTimeout(3000);
  const inbox = async () => Number((await page.locator('nav.side button:has-text("Inbox")').first().textContent()).replace(/\D/g, '') || 0);
  const before = await inbox();
  await page.screenshot({ path: `${out}/mark-answered-before.png` });
  await mark.click();
  const marked = page.locator('.marked-answered');
  await marked.waitFor();
  assert.equal((await marked.textContent()).trim(), 'Marked answered, nothing sent · Undo');
  assert.equal(await page.locator('.mark-answered-row').count(), 0);
  assert.equal(await inbox(), before - 1, 'the Inbox stops counting it');
  await marked.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/mark-answered-after.png` });
  // The mark is kept in the window's storage, so a reload keeps it.
  await page.reload();
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('.marked-answered').waitFor();
  await page.locator('.mark-answered-undo').click();
  await page.locator('.mark-answered-row .mark-answered').waitFor();
  assert.deepEqual(errors, []);
  console.log('mark answered: shown, marked, kept across a reload, undone');
} finally {
  await browser.close();
}
