// Headless check: ?tasknews gives the Inbox news that task-7k2.7, a needs-you task the host is
// Accountable for, is blocked, with no localStorage seeding in the check. The task really is
// blocked, so the Inbox's reads of the tasks keep the news, across a reload too.
//   python3 scripts/check-ui.py -- node dev/inboxTaskNews.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // The news row: without the news the same task still shows, as a plain needs-you row.
  const row = page.locator("section[aria-label='Tasks that need you'] .inbox-item").filter({ hasText: "Mock data for the board. You're Accountable for it." });
  for (const pass of ['first load', 'reload']) {
    if (pass === 'first load') await page.goto(`${process.env.YOKE_MOCK_URL}?tasknews&signedin=1&silent=1&update=none`);
    else await page.reload();
    await page.locator('html[data-mock-ready]').waitFor();
    await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
    await row.waitFor({ timeout: 15000 });
    // Long enough for the task reads that drop news which no longer holds.
    await page.waitForTimeout(2500);
    assert.equal(await row.count(), 1, `the news stays after the task reads (${pass})`);
  }
  const news = await page.evaluate(() => JSON.parse(localStorage.getItem('yoke.inbox.tasks')));
  assert.deepEqual(news.map((n) => [n.id, n.to, n.why]), [['yoke-7k2.7', 'blocked', 'accountable']]);
  await page.locator('main.inbox').screenshot({ path: `${out}/inbox-task-news.png` });
  assert.deepEqual(errors, []);
  console.log('ok inbox task news');
} finally {
  await browser.close();
}
