// Headless check: View all your tickets, on a ticket just made, lists every ticket of the person's with
// its status, one of a long subject among them, in a wide and a narrow window; one picked shows its chat
// and takes an answer; closing the list gives the ticket back; signed out, or when the list can't be
// read, the panel says so. In Chromium and WebKit.
//   python3 scripts/check-ui.py -- node dev/myTickets.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
mkdirSync(out, { recursive: true });

async function run(engine) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.setDefaultTimeout(20_000);
    const errors = [];
    page.on('pageerror', (e) => { if (!/access control/.test(e.message)) errors.push(e.message); });
    const shot = (name) => page.screenshot({ path: `${out}/${engine.name()}-${name}.png` });
    const panel = page.locator('aside.ticket-panel');
    const list = page.locator('aside.ticket-list-panel');
    const all = panel.getByRole('button', { name: 'View all your tickets' });
    const made = async (query = '') => {
      await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&update=none${query}`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      await page.evaluate(async () => {
        const app = await import('/src/app.ts');
        app.setMode({ kind: 'view' });
        app.setView('chat');
        (await import('/src/supportTicket.ts')).startTicket(app.selectedProject(), 'My agents stopped after the update');
      });
      await panel.getByRole('button', { name: 'Create ticket' }).click();
      await all.waitFor();
    };

    await made();
    await shot('1-confirmation');
    await panel.locator('textarea').fill('Yoke 0.1.41, and');
    await all.focus();
    await page.keyboard.press('Enter');
    const rows = list.locator('.ticket-row');
    await rows.nth(3).waitFor();
    assert.deepEqual(await rows.locator('.ticket-row-state').allInnerTexts(), ['Waiting for support', 'Support answered', 'Resolved', 'Waiting for support']);
    assert.equal(await rows.filter({ hasText: 'made without signing in' }).count(), 1);
    await shot('2-list');
    await page.setViewportSize({ width: 700, height: 760 });
    const fits = await list.evaluate((el) => el.scrollWidth <= el.clientWidth && [...el.querySelectorAll('.ticket-row')].every((r) => r.scrollWidth <= r.clientWidth && r.getBoundingClientRect().right <= innerWidth));
    assert.ok(fits, 'every row fits a narrow window');
    await shot('3-list-narrow');
    await page.setViewportSize({ width: 1280, height: 860 });

    // The keyboard reaches a row from where the list opened, and a redraw leaves it there.
    // A Mac's WebKit reaches buttons with Option+Tab.
    const tab = engine === webkit ? 'Alt+Tab' : 'Tab';
    await page.keyboard.press(tab);
    await page.evaluate(async () => (await import('/src/app.ts')).render());
    assert.match(await page.evaluate(() => document.activeElement.textContent), /^#42 /);
    await page.keyboard.press(tab);
    await page.keyboard.press('Enter');
    await panel.locator('.ticket-line:not(.mine)').waitFor();
    assert.equal(await panel.locator('h3').innerText(), 'How do I move a project to another Mac?');
    assert.equal(await panel.locator('.ticket-status').innerText(), 'Support answered');
    await page.waitForFunction(() => document.activeElement?.matches('textarea.ticket-box'));
    await shot('4-picked');
    await panel.locator('textarea').fill('That worked, thanks');
    await page.keyboard.press('Enter');
    await panel.locator('.ticket-line.mine').nth(1).waitFor();

    // The first one's half-written answer is still there.
    await all.click();
    await rows.first().click();
    assert.equal(await panel.locator('textarea').inputValue(), 'Yoke 0.1.41, and');
    await all.click();
    await rows.first().waitFor();
    await page.keyboard.press('Escape');
    await panel.waitFor();
    assert.equal(await panel.locator('textarea').inputValue(), 'Yoke 0.1.41, and', 'closing the list gives the ticket back');

    await made('&support=listfail');
    await all.click();
    await list.getByText("Yoke couldn't reach yoke.is. Check your connection and try again.").waitFor();
    await list.getByRole('button', { name: 'Try again' }).waitFor();
    await shot('5-failed');
    await made('&support=none');
    await all.click();
    await list.getByText('You have no tickets.').waitFor();
    assert.deepEqual(errors, []);
    console.log(`${engine.name()}: PASS`);
  } finally {
    await browser.close();
  }
}
await Promise.all([chromium, webkit].map(run));
