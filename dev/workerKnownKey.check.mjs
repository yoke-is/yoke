// Headless check: a worker Mac whose key this Mac already trusts under another of its names
// (`?worker-new-mac&worker-known-key`). Setup says where the key is already saved, still shows the
// fingerprint and the command to check it on that Mac, and trusts it at the press.
//   python3 scripts/check-ui.py -- node dev/workerKnownKey.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { openSettings } from './settings.mjs';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?worker-new-mac&worker-known-key&worker-one-mac&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await openSettings(page);
  await page.locator('section.macs-section').getByRole('button', { name: 'Add a Mac' }).click();
  const setup = page.locator('section.worker-setup');
  await setup.locator('.worker-mac input:checked').waitFor();
  await setup.getByLabel('Project folder on that Mac').fill('/Users/ana/projects/app');
  await setup.getByRole('button', { name: 'Check this Mac' }).click();

  const step = setup.locator('.worker-contact-step');
  await step.locator('h4').waitFor();
  await step.scrollIntoViewIfNeeded();
  await step.screenshot({ path: `${out}/known-key-${tag}.png` });
  const shown = {
    title: await step.locator('h4').textContent(),
    say: await step.locator('h4 + p').textContent(),
    fingerprint: /^SHA256:/.test(await step.locator('.worker-fingerprint').textContent()),
    command: await step.locator('.worker-key-command').count(),
  };
  console.log(JSON.stringify(shown));
  assert.deepEqual(shown, {
    title: 'Is this your Pool House iMac?',
    say: "The key Pool House iMac (Pool-House-iMac.local) offers is already trusted here as 100.101.7.12. If 100.101.7.12 is this same Mac, trust it under this name too, once. If you're not sure, run the command below on Pool House iMac: it shows the same key.",
    fingerprint: true,
    command: 1,
  });
  await step.getByRole('button', { name: 'Trust this Mac' }).click();
  await step.locator('h4', { hasText: 'Let this Mac connect to Pool House iMac' }).waitFor();
  assert.deepEqual(errors, []);
  console.log('ok known key');
} finally {
  await browser.close();
}
