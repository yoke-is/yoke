// Headless check: a guest the host removed sees Leave in the notice on Chat and Board and in the
// project switcher's menu, and a greyed message box that says why.
//   python3 scripts/check-ui.py -- node dev/guestLeave.check.mjs OUT_DIR
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const url = new URL(process.env.YOKE_MOCK_URL);
  for (const [k, v] of [['mode', 'guest'], ['removed', '1'], ['project', 'Launch'], ['signedin', '1'], ['relay', 'up'], ['silent', '1'], ['update', 'none']]) url.searchParams.set(k, v);
  await page.goto(url.href);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const banner = page.locator('main .banner', { hasText: 'DROdio removed you from this project.' });
  await banner.waitFor();
  assert.equal(await banner.getByRole('button', { name: 'Leave project' }).count(), 1);
  assert.equal(await page.locator('.composer-wrap .vc-send').count(), 0);
  const box = page.getByRole('textbox', { name: 'Message: DROdio removed you from this project', exact: true });
  await box.waitFor();
  assert.equal(await box.isDisabled(), true);
  const side = page.getByRole('navigation', { name: 'Projects' });
  // The projects list is in the switcher's menu.
  await side.locator('.project-switch').click();
  const leave = side.getByRole('button', { name: /^Leave / });
  await leave.waitFor();
  assert.equal(await leave.count(), 1);
  await page.screenshot({ path: `${out}/${process.env.SHOT_TAG ?? 'after'}-switcher.png` });
  await page.keyboard.press('Escape');
  await leave.waitFor({ state: 'hidden' });
  await page.screenshot({ path: `${out}/${process.env.SHOT_TAG ?? 'after'}-chat.png` });
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  const onBoard = page.locator('main.board > .build-bar + .banner', { hasText: 'DROdio removed you from this project.' });
  await onBoard.waitFor();
  assert.equal(await onBoard.getByRole('button', { name: 'Leave project' }).count(), 1);
  await page.screenshot({ path: `${out}/${process.env.SHOT_TAG ?? 'after'}-board.png` });
  assert.deepEqual(errors, []);
  console.log('guestLeave: ok');
} finally {
  await browser.close();
}
