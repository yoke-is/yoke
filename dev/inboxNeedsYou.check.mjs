// Headless check that the Inbox is the one place for what needs the person: the sidebar's Inbox
// row opens it, it lists the tasks that need you and the Hands items with their steps, and the sidebar
// has no Hands button.
//   python3 scripts/check-ui.py -- node dev/inboxNeedsYou.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const width of [1280, 760]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?hands&needs=2`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('nav.side').waitFor();
    await page.mouse.move(700, 400);
    await page.screenshot({ path: `${out}/${width}-1-build${tag}.png` });
    if (tag === '-before') { await page.close(); continue; }
    assert.equal(await page.locator('nav.side').getByRole('button', { name: /^Hands/ }).count(), 0, 'the sidebar has no Hands button');
    await page.locator('nav.side').getByRole('button', { name: /^Inbox/ }).click();
    const tasks = page.locator(".inbox section[aria-label='Tasks that need you']");
    await tasks.locator('.inbox-item').first().waitFor();
    const hands = page.locator(".inbox section[aria-label='Only you can do']");
    // It starts closed; its heading opens it.
    const open = hands.locator('.needs-toggle');
    assert.equal(await open.getAttribute('aria-expanded'), 'false');
    await open.click();
    await hands.locator('[data-hands-id]').first().waitFor();
    assert.match(await hands.textContent(), /Finish signing in.*Complete the browser's sign-in/);
    await page.screenshot({ path: `${out}/${width}-2-inbox${tag}.png`, fullPage: true });
    const first = hands.locator('[data-hands-id]').first();
    const id = await first.getAttribute('data-hands-id');
    await first.hover();
    await first.locator('.inbox-dismiss').click();
    await page.locator('.inbox-dismissed-note').getByRole('button', { name: 'Undo' }).waitFor();
    assert.equal(await hands.locator(`[data-hands-id="${id}"]`).count(), 0, 'the dismissed item left the list');
    await page.screenshot({ path: `${out}/${width}-3-dismissed${tag}.png`, fullPage: true });
    await tasks.locator('.inbox-item').first().click();
    await page.locator('main.board').waitFor();
    await page.screenshot({ path: `${out}/${width}-4-task-opened${tag}.png` });
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('ok inbox is the one place');
} finally { await browser.close(); }
