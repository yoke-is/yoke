// Headless check: Share's Domain row for a project on the project server, a domain in it with its
// role and joined count, the confirmation Remove asks with that count, and the People list's
// "Left ibm.com" for someone the relay took out.
//   SHOT_DIR=DIR python3 scripts/check-ui.py -- node dev/domainShare.check.mjs
// On a server without domain sharing (?domains=off) the row says so in place of the form.
// Mock: ?domains lists ibm.com (Collaborator, 4 joined); ?members=3&relay=up opens Share.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';

const out = process.env.SHOT_DIR ?? process.argv[2] ?? '.';
mkdirSync(out, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const url = new URL(process.env.YOKE_MOCK_URL);
  for (const [k, v] of [['members', '3'], ['domains', '1'], ['relay', 'up'], ['silent', '1'], ['update', 'none']]) url.searchParams.set(k, v);
  await page.goto(url.href);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('.side button.people-invite').click();
  await page.locator('.share-domains > summary').click();
  const dialog = page.getByRole('dialog', { name: /^Share the .+ project$/ });
  const row = dialog.locator('.domain-row', { hasText: 'ibm.com' });
  await row.waitFor();
  assert.equal(await dialog.locator('.share-domains > summary').innerText(), 'Share with a domain (1)');
  assert.match(await row.textContent(), /ibm\.com\s*Collaborator\s*4 joined/);
  assert.match(await dialog.locator('.domain-help').textContent(), /verified email at the domain/);
  await dialog.locator('input.domain-input').fill('IBM.com');
  assert.equal(await dialog.locator('.domain-help').textContent(), 'Anyone who can sign in with a verified ibm.com email joins at the role you pick, without your Admit.');
  await dialog.locator('input.domain-input').fill('');
  assert.match(await dialog.locator('.share-person.left').textContent(), /Kim\s*Left ibm\.com/);
  await dialog.screenshot({ path: `${out}/${tag}-domain-row.png` });
  // A free-mail domain is refused in words.
  await dialog.locator('input.domain-input').fill('gmail.com');
  await dialog.locator('button.domain-add').click();
  await dialog.getByText("Free email domains like gmail.com can't be added. Invite people by email instead.").waitFor();
  await dialog.locator('input.domain-input').fill('');
  await row.locator('button.domain-remove').click();
  const ask = dialog.locator('.domain-confirm');
  await ask.waitFor();
  assert.match(await ask.textContent(), /Remove ibm\.com and the 4 people who joined through it\?/);
  await dialog.screenshot({ path: `${out}/${tag}-domain-remove-confirm.png` });
  await ask.locator('button.domain-remove-yes').click();
  await dialog.getByText('Removed ibm.com and the 4 people who joined through it.').waitFor();
  assert.equal(await dialog.locator('.domain-row').count(), 0);
  await dialog.screenshot({ path: `${out}/${tag}-domain-removed.png` });
  url.searchParams.set('domains', 'off');
  await page.goto(url.href);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('.side button.people-invite').click();
  await page.locator('.share-domains > summary').click();
  await dialog.getByText("Sharing with a domain isn't set up on this server. Invite people by email instead.").waitFor();
  assert.equal(await dialog.locator('.domain-form').count(), 0);
  assert.equal(await dialog.locator('button.domains-check').textContent(), 'Check again');
  assert.equal(await row.locator('button.domain-remove').count(), 1);
  await dialog.screenshot({ path: `${out}/${tag}-domain-not-set-up.png` });
  assert.deepEqual(errors, []);
  console.log('Domain row, its removal confirmation and Left ibm.com shown');
} finally {
  await browser.close();
}
