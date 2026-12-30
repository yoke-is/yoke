// Headless check: a task that needs you says how long it has been blocked, in the Inbox and at the
// top of its open card alike.
//   python3 scripts/check-ui.py -- node dev/blockedFor.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const [news, width] of [['tasknews&', 1280], ['', 1280], ['', 640]]) {
    const page = await browser.newPage({ viewport: { width, height: 860 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?${news}signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor();
    await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
    const rows = page.locator("section[aria-label='Tasks that need you'] .inbox-item");
    const row = rows.filter({ hasText: 'Mock data for the board' });
    const age = row.locator('.inbox-ago', { hasText: 'Blocked for 3 h' });
    await age.waitFor({ timeout: 15000 });
    const wide = await page.evaluate(() => { const m = document.querySelector('main.inbox'); return m.scrollWidth - m.clientWidth; });
    assert.ok(wide <= 0, `the rows fit at ${width}px (${wide}px over)`);
    await page.locator('main.inbox').screenshot({ path: `${out}/inbox-${news ? 'news' : 'plain'}-${width}.png` });
    await row.click();
    // Blocked news opens its decision first; the task is two presses on.
    if (news) for (const name of ['Discuss', 'Open on the Board']) await page.locator('.inbox-card').getByRole('button', { name }).click();
    const top = page.locator('.drawer .task-blocked-for').first();
    await top.waitFor({ timeout: 15000 }).catch(async (e) => { await page.screenshot({ path: `${out}/failed.png` }); throw e; });
    assert.equal(await top.textContent(), 'Blocked for 3 h', 'the open task says the same');
    await page.locator('.drawer').first().screenshot({ path: `${out}/task-${width}.png` });
    assert.deepEqual(errors, []);
    console.log(`ok ${news ? 'blocked news' : 'needs-you task'} at ${width}px`);
    await page.close();
  }
} finally {
  await browser.close();
}
