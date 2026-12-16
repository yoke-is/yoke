// Headless check: someone waiting to join leaves, and the host stops waiting on them.
//   python3 scripts/check-ui.py -- node dev/guestLeft.check.mjs OUT_DIR [chromium|webkit]
// Mock: ?members=3&relay=up&silent=1&update=none seeds Wren Ito waiting; window.__guestLeft("mw") is the relay's word that they left.
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const kind = process.argv[3] ?? 'chromium';
const engine = kind === 'webkit' ? webkit : chromium;
const browser = await engine.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const url = new URL(process.env.YOKE_MOCK_URL);
  url.searchParams.set('members', '3');
  for (const [k, v] of [['relay', 'up'], ['silent', '1'], ['update', 'none']]) url.searchParams.set(k, v);
  await page.goto(url.href);
  await page.locator('html[data-mock-ready]').waitFor();
  const card = page.locator('[aria-label="Wren Ito is waiting to join"]');
  const light = page.locator('[title*="Wren Ito is waiting on you"], [aria-label*="Wren Ito is waiting on you"]');
  // The chat's card and the sidebar's light, where this build has them.
  await page.waitForTimeout(800);
  const hasCard = (await card.count()) > 0;
  console.log(`${kind}: card before ${hasCard}, light before ${await light.count()}`);
  await page.screenshot({ path: `${out}/${kind}-1-chat-before.png` });

  await page.locator('button.bar-act[aria-label="Invite people"]').click();
  const dialog = page.getByRole('dialog', { name: /^Share the .+ project$/ });
  const admit = dialog.getByRole('button', { name: 'Admit Wren Ito' });
  await admit.waitFor();
  await dialog.screenshot({ path: `${out}/${kind}-2-share-before.png` });

  await page.evaluate(() => window.__guestLeft('mw'));
  await admit.waitFor({ state: 'detached' });
  assert.equal(await dialog.getByText('Wren Ito').count(), 0, 'Wren Ito is gone from the people list');
  assert.equal(await dialog.getByText('Sam Ortiz').count() > 0, true, 'the admitted people stay');
  await dialog.screenshot({ path: `${out}/${kind}-3-share-after.png` });
  await page.keyboard.press('Escape');
  await card.waitFor({ state: 'detached' });
  assert.equal(await light.count(), 0, 'no light names Wren Ito');
  await page.screenshot({ path: `${out}/${kind}-4-chat-after.png` });
  assert.deepEqual(errors, []);
  console.log(`${kind}: ok`);
} finally {
  await browser.close();
}
