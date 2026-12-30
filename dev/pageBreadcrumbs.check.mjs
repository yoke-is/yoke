// Headless check: every main page's top bar is the Settings one, a "Yoke › Page" breadcrumb (the
// Inbox's names whose it is) with Here/Away on the right, and no page repeats its name in a large heading of its own.
//   python3 scripts/check-ui.py --base origin/main -- node dev/pageBreadcrumbs.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const before = tag === 'before';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const failures = [];
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?library=demo`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const side = page.locator('nav.side');
  const pages = [
    ['Settings', () => page.keyboard.press('Meta+,')],
    ['Library', () => side.getByRole('button', { name: 'Library', exact: true }).click()],
    ['Memory', () => side.getByRole('button', { name: 'Memory', exact: true }).click()],
    ['Inbox', () => side.getByRole('button', { name: /^Inbox/ }).click()],
    ['People', () => side.getByRole('button', { name: 'People', exact: true }).click()],
    ['Add project', async () => { await side.locator('.project-switch').click(); await side.getByRole('button', { name: 'Add project' }).click(); }],
  ];
  for (const [name, open] of pages) {
    await open();
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${out}/${tag}-${name.toLowerCase().replace(' ', '-')}.png` });
    if (before) continue;
    const crumb = page.locator('header.app-bar nav[aria-label="Breadcrumb"]');
    try {
      assert.equal((await crumb.textContent())?.replace(/\s+/g, ' ').trim(), name === 'Inbox' ? "Me's Inbox" : `Yoke › ${name}`);
      assert.equal(await page.locator('header.app-bar .availability, header.app-bar [aria-label*="Here"], header.app-bar [aria-label*="Away"]').count() > 0, true, 'Here/Away is in the bar');
      assert.equal(await page.locator('main h1').count(), 0, `${name}: no large page title under the bar`);
    } catch (e) { failures.push(`${name}: ${e.message}`); }
  }
  if (!before) {
    // Library's adding controls stay one click away.
    await side.getByRole('button', { name: 'Library', exact: true }).click();
    for (const label of ['Upload files', 'Paste content', 'Add a URL']) {
      if (!(await page.getByRole('button', { name: label }).isVisible())) failures.push(`Library: ${label} is not visible`);
    }
    // The breadcrumb's project goes back to its chat.
    await page.locator('header.app-bar .crumb-lead').click();
    await page.locator('main.chat').waitFor();
  }
  if (errors.length) failures.push(`page errors: ${errors.join('; ')}`);
} finally {
  await browser.close();
}
if (failures.length) { console.error(failures.join('\n')); process.exit(1); }
console.log(`ok (${tag})`);
