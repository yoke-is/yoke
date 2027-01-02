// Headless check: a task under Only you can do shows its blocker, the proposed fix and what you can do,
// opens the card a Needs you row opens, and is approved, undone and approved again from the keyboard.
//   python3 scripts/check-ui.py -- node dev/inboxApprove.check.mjs OUT_DIR    (ENGINE=webkit for WebKit)
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const engine = process.env.ENGINE === 'webkit' ? webkit : chromium;
const browser = await engine.launch({ headless: true, ...(process.env.CHROME_PATH && engine === chromium ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  await Promise.all([1280, 390].flatMap((width) => ['light', 'dark'].map(async (colorScheme) => {
    const context = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 2, colorScheme });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?hands=tasks`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('nav.side').getByRole('button', { name: /^Inbox/ }).click();
    const item = page.locator('[data-hands-id=address]');
    await item.waitFor();
    if (tag !== '-before') await item.locator('.hands-ask').waitFor();
    const shot = (name) => page.screenshot({ path: `${out}/${name}-${width}-${colorScheme}${tag}.png` });
    await item.scrollIntoViewIfNeeded();
    await shot('item');
    if (tag === '-before') return void (await context.close());
    const text = await item.innerText();
    for (const words of ['The blocker', 'buying one spends money', 'Proposed fix', 'for $12 a year', 'What you can do', 'Approve buying orchard-launch.example']) assert.ok(text.includes(words), `${words} in ${text}`);
    assert.equal(await page.locator('[data-hands-id=receipts] .approve').count(), 0, 'a step to do has no Approve');
    const spills = await page.locator('.hands-list > li').evaluateAll((all) => all.some((li) => li.scrollWidth > li.clientWidth + 1 || li.getBoundingClientRect().right > innerWidth));
    assert.equal(spills, false, 'nothing spills out of an item');

    // The item opens the card, over the Inbox as it is.
    await item.locator('.task-open').click();
    const card = page.locator('.inbox-card');
    await card.getByRole('button', { name: 'Approve', exact: true }).waitFor();
    await shot('card');
    await page.keyboard.press('Escape');
    await card.waitFor({ state: 'detached' });
    assert.equal(await page.locator('main.inbox .hands-list > li').count(), 2, 'the Inbox shows what it did');

    // The words that follow a press take the keyboard, so Enter pressed again does nothing.
    const said = item.locator('.hands-ask-said');
    const approve = item.locator('.hands-ask-actions .approve');
    await approve.focus();
    await page.keyboard.press('Enter');
    await said.filter({ hasText: 'Approved on the task.' }).waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.className), 'hands-ask-said');
    await page.keyboard.press('Enter');
    assert.equal(await approve.count(), 0);
    await shot('approved');
    await item.getByRole('button', { name: /^Undo/ }).focus();
    await page.keyboard.press('Enter');
    await said.filter({ hasText: 'Approval withdrawn.' }).waitFor();
    await approve.waitFor();
    await approve.focus();
    await page.keyboard.press('Enter');
    await said.filter({ hasText: 'Approved on the task.' }).waitFor();
    assert.deepEqual(errors, []);
    await context.close();
  })));
  console.log('ok an Only you can do item shows its blocker and is approved in place');
} finally { await browser.close(); }
