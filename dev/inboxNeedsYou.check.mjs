// Headless check that the Inbox is the one place for what needs the person: the sidebar's Inbox
// row opens it, it lists the tasks that need you and the Hands items with their steps, and the sidebar
// has no Hands button. After a scheduled recheck, what is left says what to do in one line, and what
// Yoke took off is under Handled, which says why, with Put back.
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
    await hands.locator('[data-hands-id]').first().waitFor();
    assert.match(await hands.textContent(), /Finish signing in.*Complete the browser's sign-in/);
    await page.screenshot({ path: `${out}/${width}-2-inbox${tag}.png`, fullPage: true });
    await hands.getByRole('button', { name: 'Mark handled' }).first().click();
    // It leaves the list, with an Undo in sight that has the keyboard, and Handled keeps it.
    const note = page.locator('.inbox-handled-note');
    await note.waitFor();
    assert.equal(await hands.locator('[data-hands-id="sign-in"]').count(), 0, 'the handled item left the list');
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Undo');
    const handled = page.locator('.inbox-handled');
    assert.equal(await handled.locator('.inbox-handled-row').isVisible(), false, 'Handled starts closed');
    await handled.locator('.inbox-handled-toggle').click();
    assert.match(await handled.locator('.inbox-handled-row').innerText(), /Finish signing in[\s\S]*Put back/);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing overflows');
    await page.screenshot({ path: `${out}/${width}-3-handled${tag}.png`, fullPage: true });
    // It stays gone after a restart, and Put back returns it.
    await page.reload();
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('nav.side').getByRole('button', { name: /^Inbox/ }).click();
    await handled.locator('.inbox-handled-toggle').click();
    assert.equal(await note.count(), 0, 'the Undo ended');
    assert.equal(await hands.locator('[data-hands-id="sign-in"]').count(), 0);
    await handled.getByRole('button', { name: /^Put back/ }).click();
    await hands.locator('[data-hands-id="sign-in"]').waitFor();
    assert.equal(await handled.count(), 0);
    await tasks.locator('.inbox-item').first().click();
    await page.locator('.task-panel .drawer').waitFor();
    assert.equal(await page.locator('main.inbox').count(), 1, 'the task opens over the Inbox');
    await page.screenshot({ path: `${out}/${width}-4-task-opened${tag}.png` });
    assert.deepEqual(errors, []);
    await page.close();
  }
  for (const colorScheme of ['light', 'dark']) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, colorScheme });
    await page.goto(`${process.env.YOKE_MOCK_URL}?hands=swept`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('nav.side').getByRole('button', { name: /^Inbox/ }).click();
    const hands = page.locator(".inbox section[aria-label='Only you can do']");
    await hands.locator('.needs-toggle').click();
    assert.equal(await hands.locator('.inbox-count').textContent(), '2', 'only what still needs the person counts');
    assert.equal(await hands.locator('[data-hands-id=device] .hands-todo').textContent(), "What to do: Wake the other Mac and join it to this Mac's network.");
    assert.equal(await hands.locator('[data-hands-id=merged]').count(), 0, 'what Yoke took off left the list');
    await page.locator('.inbox-handled-toggle').click();
    const merged = page.locator('.inbox-handled-row', { hasText: 'Approve the export change' });
    assert.match(await merged.innerText(), /Yoke marked this handled: Its pull request merged yesterday\.[\s\S]*Put back/);
    await page.screenshot({ path: `${out}/swept-${colorScheme}${tag}.png` });
    await page.close();
  }
  console.log('ok inbox is the one place');
} finally { await browser.close(); }
