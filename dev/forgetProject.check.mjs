// Headless check of Forget project in the mock: the sidebar's trash asks in a centered modal,
// the row stays as it was, and Escape and Cancel close it with focus back on the trash.
//   python3 scripts/check-ui.py -- node dev/forgetProject.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const openProjects = async () => { if (!(await page.locator('nav.side .project-menu').count())) await page.locator('nav.side .project-switch').click(); };
  await openProjects();
  const trash = page.locator('nav.side .projects li > .trash').first();
  await trash.waitFor({ state: 'attached' });
  const name = (await trash.getAttribute('aria-label')).replace(/^Remove /, '');
  const row = trash.locator('xpath=..');
  const before = await row.innerHTML();
  const dialog = page.locator('dialog.confirm-dialog');

  await row.hover();
  await trash.click();
  await dialog.waitFor();
  assert.equal(await dialog.locator('h2').textContent(), `Forget ${name}?`);
  assert.match(await dialog.textContent(), /Its folder stays and its Library is deleted\./);
  assert.equal(await row.innerHTML(), before, 'the sidebar row stays as it was');
  const box = await dialog.boundingBox();
  assert.ok(Math.abs(box.x + box.width / 2 - 640) < 4 && Math.abs(box.y + box.height / 2 - 400) < 40, `centered: ${JSON.stringify(box)}`);
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Cancel');
  await page.screenshot({ path: `${out}/forget-project-dialog.png` });

  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), `Remove ${name}`);

  await trash.press('Enter');
  await dialog.waitFor();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), `Remove ${name}`);
  await openProjects();
  assert.equal(await page.locator('nav.side .projects li').filter({ hasText: name }).count() > 0, true, 'Cancel keeps the project');
  assert.deepEqual(errors, []);
  console.log(`ok: Forget ${name} asks in a centered dialog`);
} finally {
  await browser.close();
}
