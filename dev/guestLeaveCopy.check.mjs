// Headless check: an admitted guest's sidebar Leave asks first, and says how they could come back.
//   python3 scripts/check-ui.py -- node dev/guestLeaveCopy.check.mjs OUT_DIR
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
  for (const [k, v] of [['mode', 'guest'], ['project', 'Launch'], ['signedin', '1'], ['relay', 'up'], ['silent', '1'], ['update', 'none']]) url.searchParams.set(k, v);
  await page.goto(url.href);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const side = page.getByRole('navigation', { name: 'Projects' });
  // The projects list is in the switcher's menu.
  await side.locator('.project-switch').click();
  const leave = side.getByRole('button', { name: /^Leave / });
  await leave.hover();
  await leave.click();
  const dialog = page.locator('dialog[open]');
  await dialog.waitFor();
  const text = await dialog.textContent();
  console.log(`dialog: ${text}`);
  await page.screenshot({ path: `${out}/${process.env.SHOT_TAG ?? 'after'}-leave.png` });
  // The --base run shows main's words for the before shot, so only the after run checks them.
  if ((process.env.SHOT_TAG ?? 'after') === 'after') {
    assert.match(text, /To come back, you'd need a secret link the owner hasn't revoked, or a new invite\./);
  }
  assert.deepEqual(errors, []);
  console.log('guestLeaveCopy: ok');
} finally {
  await browser.close();
}
