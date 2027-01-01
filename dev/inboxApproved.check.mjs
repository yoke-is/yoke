// Headless check that a task approved on its Inbox card leaves the list and the count by itself: the
// card says it was approved, and behind it the Inbox says so once, with Put back, which has the
// keyboard when the card closes.
//   python3 scripts/check-ui.py -- node dev/inboxApproved.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const width of [1280, 760]) {
    const page = await browser.newPage({ viewport: { width, height: 860 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?needs=2&merge=49&signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const shot = (n) => page.screenshot({ path: `${out}/approved-${width}-${n}.png` });
    const row = page.locator('nav.side').getByRole('button', { name: /^Inbox/ });
    await row.click();
    const ask = page.locator("section[aria-label='Merge approvals'] .merge-ask", { hasText: 'Land the voice composer' });
    await ask.waitFor();
    const count = async () => Number((await row.innerText()).match(/\d+/)[0]);
    const before = await count();
    await shot('1-before');
    await ask.getByRole('button', { name: /^Review/ }).click();
    const card = page.locator('.inbox-card');
    await card.getByRole('button', { name: 'Approve merge #49' }).click();
    await card.getByText('Approved. Posted on the task.').waitFor();
    await ask.waitFor({ state: 'detached' });
    assert.equal(await count(), before - 1, 'the count went down by one');
    assert.ok(await page.evaluate(() => !!document.activeElement?.closest('.inbox-card') || document.activeElement === document.body), 'the keyboard stays with the open card');
    await shot('2-card');
    await page.keyboard.press('Escape');
    await card.waitFor({ state: 'detached' });
    const note = page.locator('.inbox-handled-note');
    assert.equal(await note.innerText(), 'Approved “Land the voice composer”, so it left the list. Put back');
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Put back');
    assert.equal(await page.locator('.inbox-item', { hasText: 'Land the voice composer' }).count(), 0, 'listed nowhere else');
    await shot('3-gone');
    // Put back, it is a task that needs you: its merge is approved, so that isn't asked again.
    await page.keyboard.press('Enter');
    await page.locator("section[aria-label='Tasks that need you'] .inbox-item", { hasText: 'Land the voice composer' }).waitFor();
    assert.equal(await count(), before);
    assert.deepEqual(errors, []);
    await page.close();
    console.log(`${width}: ok`);
  }
} finally {
  await browser.close();
}
