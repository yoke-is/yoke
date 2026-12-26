// Headless check: a worker Mac Yoke has never reached (`?worker-new-mac`). Settings → Macs → Add a Mac
// picks it, shows the key it offers and the command that shows the same key on that Mac, trusts it at
// the press, asks for the account's password once, then goes on to the usual check; Undo shows for both.
// A Mac Yoke won't send the password to (`&worker-no-password=…`) gets no password field, only the reason
// and I'll set up the key myself.
//   python3 scripts/check-ui.py -- node dev/workerContact.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { openSettings } from './settings.mjs';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?worker-new-mac&worker-one-mac&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await openSettings(page);
  const macs = page.locator('section.macs-section');
  await macs.getByRole('button', { name: 'Add a Mac' }).click();
  const setup = page.locator('section.worker-setup');
  await setup.locator('.worker-mac input:checked').waitFor();
  await setup.getByLabel('Project folder on that Mac').fill('/Users/ana/projects/app');
  await setup.getByRole('button', { name: 'Check this Mac' }).click();

  const step = setup.locator('.worker-contact-step');
  await step.locator('h4', { hasText: 'Is this your Pool House iMac?' }).waitFor();
  assert.match(await step.locator('.worker-fingerprint').textContent(), /^SHA256:/);
  assert.equal(await step.locator('.worker-key-command code').textContent(), 'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub');
  assert.equal(await setup.locator('.worker-tools').count(), 0, 'setup waits for the key to be trusted');
  await step.scrollIntoViewIfNeeded();
  await setup.screenshot({ path: `${out}/contact-1-trust.png` });

  await step.getByRole('button', { name: 'Trust this Mac' }).click();
  await step.locator('h4', { hasText: 'Let this Mac connect to Pool House iMac' }).waitFor();
  assert.ok(await setup.getByRole('button', { name: "Forget this Mac's key" }).isVisible());
  await setup.screenshot({ path: `${out}/contact-2-password.png` });

  await step.getByLabel('Password on that Mac').fill('not-a-real-password');
  await step.getByRole('button', { name: 'Connect' }).click();
  await setup.locator('.worker-tools').waitFor();
  assert.equal(await setup.locator('.worker-contact-step').count(), 0);
  assert.ok(await setup.getByRole('button', { name: "Remove this Mac's key there" }).isVisible());
  assert.ok(!(await page.content()).includes('not-a-real-password'), 'the password is nowhere on the page');
  await setup.screenshot({ path: `${out}/contact-3-checked.png` });

  for (const [why, says] of [['proxied', 'through another machine'], ['not_own_key', 'shared list'], ['lists_apart', 'check together'], ['known_hosts_command', 'KnownHostsCommand'], ['keys_unread', 'every key'], ['cant_check', 'read /etc/ssh/ssh_known_hosts,'], ['folder', '/etc/ssh/ssh_known_hosts is a folder']]) {
    const other = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
    other.on('pageerror', (e) => errors.push(e.message));
    await other.goto(`${process.env.YOKE_MOCK_URL}?worker-new-mac&worker-no-password=${why}&worker-one-mac&update=none`);
    await other.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await openSettings(other);
    await other.locator('section.macs-section').getByRole('button', { name: 'Add a Mac' }).click();
    const own = other.locator('section.worker-setup');
    await own.locator('.worker-mac input:checked').waitFor();
    await own.getByLabel('Project folder on that Mac').fill('/Users/ana/projects/app');
    await own.getByRole('button', { name: 'Check this Mac' }).click();
    const ownStep = own.locator('.worker-contact-step');
    await ownStep.getByRole('button', { name: 'Trust this Mac' }).click();
    await ownStep.locator('h4', { hasText: "Set up this Mac's key on Pool House iMac yourself" }).waitFor();
    assert.match(await ownStep.textContent(), new RegExp(says));
    assert.equal(await own.locator('.worker-password').count(), 0, 'no password field');
    assert.equal(await ownStep.getByRole('button', { name: 'Connect' }).count(), 0);
    assert.ok(await ownStep.getByRole('button', { name: "I'll set up the key myself" }).isVisible());
    await own.screenshot({ path: `${out}/contact-own-key-${why}.png` });
    await other.close();
  }

  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
