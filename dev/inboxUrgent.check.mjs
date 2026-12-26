// Headless check of the Inbox's Too many Urgent tasks: the card lists the quiet tasks, Keep takes one
// off, the main button lowers the rest, each has its Undo, and the badge agrees throughout.
//   python3 scripts/check-ui.py -- node dev/inboxUrgent.check.mjs OUT_DIR
// ENGINE=webkit runs it in WebKit, which the Mac app uses.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
const browser = await (process.env.ENGINE === 'webkit' ? webkit : chromium).launch({ headless: true });
try {
  for (const [width, scheme] of [[1280, 'light'], [1280, 'dark'], [760, 'light']]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, deviceScaleFactor: 2, colorScheme: scheme });
    page.setDefaultTimeout(15_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const open = async (flags) => {
      await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&calm&update=none${flags}`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
    };
    const shot = (name) => page.locator('main.inbox').screenshot({ path: `${out}/urgent-${name}-${width}-${scheme}.png` });
    const section = page.locator('main.inbox section[aria-label$="Urgent tasks"]');
    const says = () => page.locator('.inbox-sum > span').textContent();

    // Ten Urgent tasks are left alone.
    await open('&urgent=10');
    await page.locator('main.inbox').waitFor();
    await page.waitForTimeout(1000);
    assert.equal(await section.count(), 0);

    await open('&urgent=12');
    await section.getByRole('button', { name: 'Lower 4 to High' }).waitFor();
    assert.match(await section.textContent(), /12 tasks in .+ are Urgent\. These 4 haven't been edited or commented on/);
    assert.match(await section.textContent(), /Assigned to eng1; no edit or comment for 6 days/);
    const badge = Number(await page.locator('.inbox-badge').textContent());
    assert.equal(await says(), `${badge} waiting:`);
    await shot('list');

    await section.getByRole('button', { name: 'Keep Retry a dropped upload Urgent' }).click();
    await section.getByRole('button', { name: 'Lower 3 to High' }).click();
    await section.getByText('You lowered 3 tasks from Urgent to High.').waitFor();
    await section.getByText("You kept 1 task Urgent. This Mac won't list it again for 7 days.").waitFor();
    assert.equal(await section.locator('.urgent-rows').count(), 0);
    assert.equal(await page.locator('.inbox-badge').count() ? Number(await page.locator('.inbox-badge').textContent()) : 0, badge - 1);
    await shot('answered');

    const undo = section.getByRole('button', { name: 'Undo' });
    await undo.last().click();
    await section.getByText('You lowered').waitFor({ state: 'detached' });
    await undo.click();
    await section.getByText('Retry a dropped upload').waitFor();
    assert.equal(await page.evaluate(() => { const m = document.querySelector('main.inbox'); return m.scrollWidth - m.clientWidth; }), 0);
    assert.deepEqual(errors, []);
    await page.close();
    console.log(width, scheme, 'ok');
  }
} finally {
  await browser.close();
}
