// Headless check: someone already let in who asks to join again says so in Share and on the chat's card.
//   python3 scripts/check-ui.py -- node dev/askedAgain.check.mjs OUT_DIR
// Mock: ?members=3&waiting=again seeds Wren Ito as let in before and asking again.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const url = new URL(process.env.YOKE_MOCK_URL);
  for (const [k, v] of [['members', '3'], ['waiting', 'again'], ['relay', 'up'], ['silent', '1'], ['update', 'none']]) url.searchParams.set(k, v);
  await page.goto(url.href);
  await page.locator('html[data-mock-ready]').waitFor();
  const card = page.locator('[aria-label="Wren Ito asked to join again"]');
  await card.waitFor();
  assert.match(await card.textContent(), /They were in before\. Check with them/);
  await card.screenshot({ path: `${out}/${process.env.SHOT_TAG ?? 'after'}-card.png` });
  await page.locator('button.bar-act[aria-label="Invite people"]').click();
  const dialog = page.getByRole('dialog', { name: /^Share the .+ project$/ });
  await dialog.getByRole('button', { name: 'Admit Wren Ito' }).waitFor();
  assert.ok(await dialog.getByText('Asked to join again').count() >= 1, 'the People row says so');
  await dialog.screenshot({ path: `${out}/${process.env.SHOT_TAG ?? 'after'}-share.png` });
  assert.deepEqual(errors, []);
  console.log('asked-again card and Share row shown');
} finally {
  await browser.close();
}
