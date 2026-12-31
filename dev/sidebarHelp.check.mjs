// Headless check that Help is in the sidebar, and only there, wide, folded and narrow, for a host and a guest,
// and that a click asks Help in the project's chat, or for a guest, whose project's Concierge is the host's, opens
// Report a problem, which takes keyboard focus and gives it back.
//   python3 scripts/check-ui.py -- node dev/sidebarHelp.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const errors = [];
  const open = async (query, width, name) => {
    const page = await browser.newPage({ viewport: { width, height: 800 }, deviceScaleFactor: 2 });
    page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
    await page.goto(`${process.env.YOKE_MOCK_URL}?${query}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    return page;
  };
  const help = (page) => page.locator('nav.side').getByRole('button', { name: 'Help', exact: true });

  for (const [name, query, width] of [['host', 'update=none', 1280], ['host-narrow', 'update=none', 800], ['guest', 'mode=guest&update=none', 1280], ['guest-narrow', 'mode=guest&update=none', 600]]) {
    const page = await open(query, width, name);
    if (width < 720) await page.getByRole('button', { name: 'Projects', exact: true }).first().click();
    await help(page).waitFor();
    assert.equal(await help(page).count(), 1, `${name}: one Help`);
    await page.mouse.move(width - 20, 400);
    await page.screenshot({ path: `${out}/${name}.png` });
    await help(page).click();
    const report = page.getByRole('dialog', { name: 'Report a problem' });
    if (name.startsWith('guest')) await report.waitFor({ timeout: 5000 });
    else await page.getByText('How can I help?').first().waitFor({ timeout: 5000 });
    if (width < 720) assert.equal(await help(page).isVisible(), false, `${name}: the drawer closed`);
    await page.screenshot({ path: `${out}/${name}-opened.png` });
    const focused = (locator) => locator.evaluate((el) => el === document.activeElement);
    // The narrow window's Help is in the drawer that closed, so focus goes to the button that opens it.
    const from = width < 720 ? page.getByRole('button', { name: 'Projects', exact: true }).first() : help(page);
    if (name.startsWith('guest')) {
      assert.equal(await focused(report.getByLabel('Your email')), true, `${name}: focus is in the dialog`);
      await page.keyboard.press('Escape');
      await report.waitFor({ state: 'detached' });
    }
    assert.equal(await focused(from), true, `${name}: focus is on the control that opened Help`);

    // The same dialog, opened by keyboard from the sidebar's Search. Opening it redraws the sidebar.
    const projects = page.getByRole('button', { name: 'Projects', exact: true }).first();
    if (width < 720) await projects.click();
    const search = page.locator('nav.side').getByRole('button', { name: 'Search', exact: true });
    await search.focus();
    await page.keyboard.press('Enter');
    await page.getByRole('combobox', { name: 'Search commands' }).fill('report a problem');
    await page.keyboard.press('Enter');
    await report.waitFor({ timeout: 5000 });
    assert.equal(await focused(report.getByLabel('Your email')), true, `${name}: focus is in the dialog opened from Search`);
    await page.keyboard.press('Escape');
    await report.waitFor({ state: 'detached' });
    assert.equal(await focused(width < 720 ? projects : search), true, `${name}: focus goes back from the dialog opened from Search`);
    await page.close();
  }

  // Folded to icons, the preserver stays, named in its tooltip.
  const page = await open('update=none', 1280, 'folded');
  await page.locator('nav.side').getByRole('button', { name: 'Collapse the sidebar' }).click();
  await page.locator('nav.side.collapsed').waitFor();
  assert.equal(await help(page).getAttribute('title'), 'Help');
  await page.mouse.move(700, 400);
  await page.screenshot({ path: `${out}/folded.png` });

  assert.deepEqual(errors, []);
  console.log('sidebar help: OK');
} finally {
  await browser.close();
}
