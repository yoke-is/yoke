// Headless check of the sidebar's project dropdown: closed it shows the current project; open it lists
// every project, switches to one, closes on Escape and a click elsewhere, and makes a New project.
//   python3 scripts/check-ui.py -- node dev/projectDropdown.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const side = page.locator('nav.side');
  const trigger = side.locator('button.project-switch');
  const menu = side.locator('.project-menu');
  await trigger.waitFor();
  assert.equal(await menu.count(), 0, 'closed at first');
  assert.equal(await side.locator('ul.projects').count(), 0, 'no project list while closed');
  const current = () => trigger.locator('.name-text').innerText();
  const first = await current();
  // Closed, another project that needs you stays in sight with why (the mock's Site has a blocked agent).
  const need = side.locator('.switch-needs .switch-need');
  await need.first().waitFor();
  assert.match(await need.first().innerText(), /needs you: /);
  await page.screenshot({ path: `${out}/1-closed.png`, clip: { x: 0, y: 0, width: 320, height: 420 } });

  // Open: every project, the current one ticked, then New project.
  await trigger.click();
  await menu.waitFor();
  assert.equal(await trigger.getAttribute('aria-expanded'), 'true');
  const names = await menu.locator('button.proj .name-text').allInnerTexts();
  assert.ok(names.length >= 2, `every project is listed: ${names}`);
  assert.equal(await menu.locator('button.proj[aria-current="true"] .name-text').innerText(), first);
  assert.equal(await menu.locator('button.new-project').innerText(), 'New project');
  await page.screenshot({ path: `${out}/2-open.png`, clip: { x: 0, y: 0, width: 320, height: 520 } });

  // Picking another project switches to it and closes the menu.
  const other = names.find((n) => n !== first);
  await menu.locator('button.proj', { hasText: other }).first().click();
  await menu.waitFor({ state: 'detached' });
  assert.equal(await current(), other, 'switched');
  assert.equal(await page.evaluate(() => document.title.length > 0), true);

  // Escape and a click elsewhere close it.
  await trigger.click();
  await menu.waitFor();
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'detached' });
  await trigger.click();
  await menu.waitFor();
  await page.locator('main').first().click({ position: { x: 400, y: 300 } });
  await menu.waitFor({ state: 'detached' });
  // A press outside that ends without a click closes it too: a right-click, a Ctrl-click (a context
  // menu on the Mac) and a middle click.
  for (const [how, opts] of [['right-click', { button: 'right' }], ['Ctrl-click', { modifiers: ['Control'] }], ['middle click', { button: 'middle' }]]) {
    await trigger.click();
    await menu.waitFor();
    await page.locator('main').first().click({ position: { x: 400, y: 300 }, ...opts });
    await menu.waitFor({ state: 'detached', timeout: 2000 }).catch(() => assert.fail(`a ${how} outside left the menu open`));
  }

  // A click on another sidebar row while the menu is open does what it says, and closes the menu.
  await trigger.click();
  await menu.waitFor();
  // The open menu covers the project's own pages under it, so the row clicked is the Inbox above it.
  const inboxRow = side.locator('button.add', { hasText: 'Inbox' });
  await inboxRow.click();
  await side.locator('button.add[aria-current="page"]', { hasText: 'Inbox' }).waitFor();
  assert.equal(await menu.count(), 0, 'closed by the click on the Inbox');

  // New project opens the add form.
  await trigger.click();
  await menu.locator('button.new-project').click();
  await page.locator('.add-form').waitFor();
  assert.equal(await menu.count(), 0, 'closed after New project');
  await page.screenshot({ path: `${out}/3-new-project.png` });

  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ first, switchedTo: other, names }));
  console.log('projectDropdown: ok');
} finally {
  await browser.close();
}
