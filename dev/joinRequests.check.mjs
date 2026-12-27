// Headless check: requests to join from shared items show on the chat's card and in Share's People,
// with Admit and Dismiss, each undoable.
//   python3 scripts/check-ui.py -- node dev/joinRequests.check.mjs OUT_DIR
// Mock: ?members=3&requests seeds Lena Fischer asking from a task and Omar Haddad already invited.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const url = new URL(process.env.YOKE_MOCK_URL);
  for (const [k, v] of [['members', '3'], ['requests', '1'], ['photos', '1'], ['relay', 'up'], ['silent', '1'], ['update', 'none']]) url.searchParams.set(k, v);
  await page.goto(url.href);
  await page.locator('html[data-mock-ready]').waitFor();
  const card = page.locator('[aria-label="Lena Fischer asked to join"]');
  await card.waitFor();
  assert.match(await card.textContent(), /lena@example\.com\. Asked from task-7k2\.4\./);
  assert.equal(await page.locator('[aria-label="Omar Haddad asked to join"]').count(), 0, 'an invited request has no card');
  // Of the page, not the card: the chat may redraw the card while an element's screenshot waits on it.
  await page.screenshot({ path: `${out}/${tag}-request-card.png`, clip: await card.boundingBox() });

  await page.locator('.side button.people-invite').click();
  const dialog = page.getByRole('dialog', { name: /^Share the .+ project$/ });
  const lena = dialog.locator('.share-person.request', { hasText: 'Lena Fischer' });
  const omar = dialog.locator('.share-person.request', { hasText: 'Omar Haddad' });
  await lena.getByRole('button', { name: 'Admit Lena Fischer' }).waitFor();
  assert.match(await lena.textContent(), /lena@example\.com.*Asked from task-7k2\.4/);
  assert.match(await omar.textContent(), /Asked from epic-7k2.*Invite sent/);
  await dialog.screenshot({ path: `${out}/${tag}-request-share.png` });

  // Dismiss, then its Undo.
  await lena.getByRole('button', { name: 'Dismiss' }).click();
  await dialog.getByText("Dismissed Lena Fischer's request to join.").waitFor();
  assert.equal(await lena.count(), 0);
  // The chat draws a moment after the dialog.
  await card.waitFor({ state: 'detached', timeout: 5000 });
  await dialog.locator('.room-note', { hasText: 'Dismissed Lena' }).getByRole('button', { name: 'Undo' }).click();
  await lena.getByRole('button', { name: 'Admit Lena Fischer' }).waitFor();

  // Admit, then its Undo.
  await lena.getByRole('button', { name: 'Admit Lena Fischer' }).click();
  await lena.getByText('Invite sent').waitFor();
  await lena.getByRole('button', { name: 'Undo' }).click();
  await lena.getByRole('button', { name: 'Admit Lena Fischer' }).waitFor();
  assert.deepEqual(errors, []);
  console.log('requests to join shown, with Admit, Dismiss and their Undo');
} finally {
  await browser.close();
}
