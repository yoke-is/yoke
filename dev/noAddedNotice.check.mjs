// Headless check: adding a project opens its chat with no "Added … with its own swarm" line above
// it, and the project menu still offers Remove for it.
//   python3 scripts/check-ui.py -- node dev/noAddedNotice.check.mjs OUT_DIR
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { openProjectMenu } from './projectMenu.mjs';

const out = process.argv[2] ?? '.';
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const url = new URL(process.env.YOKE_MOCK_URL);
  for (const [k, v] of [['silent', '1'], ['update', 'none']]) url.searchParams.set(k, v);
  await page.goto(url.href);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const shot = (name) => page.screenshot({ path: `${out}/${process.env.SHOT_TAG ? `${process.env.SHOT_TAG}-` : ''}${name}.png` });

  const side = page.getByRole('navigation', { name: 'Projects' });
  await openProjectMenu(page);
  await side.getByRole('button', { name: 'Add project' }).click();
  await page.locator('main').getByRole('button', { name: /^Use an existing folder/ }).click();
  const folder = page.locator('main input[name=folder]');
  await folder.waitFor();
  await page.locator('main input[name=name]').fill('Alligator Simulator');
  await folder.fill('/Users/me/Projects/AlligatorSimulator');
  await page.locator('main').getByRole('button', { name: 'Add project', exact: true }).click();
  await page.locator('.app-bar h1', { hasText: 'Alligator Simulator' }).waitFor();
  // The line is drawn once the log is read, a moment after the chat opens.
  await page.waitForTimeout(1500);
  await shot('added');
  assert.equal(await page.locator('.team-line').count(), 0, 'no Added line above the new chat');
  assert.equal(await page.getByText('with its own swarm').count(), 0);

  await openProjectMenu(page);
  await side.getByRole('button', { name: 'Remove Alligator Simulator' }).waitFor({ state: 'attached' });
  assert.deepEqual(errors, []);
  console.log('no added notice check: ok');
} finally {
  await browser.close();
}
