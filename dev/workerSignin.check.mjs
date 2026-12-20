// Headless check of the worker Mac's Codex sign-in step in the mock: the step says the sign-in is
// done in this Mac's browser, the code and the Mac's name each have a Copy button, and Open the
// sign-in page again still opens it while Yoke checks for the sign-in (`?worker-slow` holds each
// check for 3 s).
//   python3 scripts/check-ui.py -- node dev/workerSignin.check.mjs OUT_DIR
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
  await page.goto(`${process.env.YOKE_MOCK_URL}?worker-slow&worker-one-mac&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await openSettings(page);
  const macs = page.locator('section.macs-section');
  await macs.getByRole('button', { name: 'Add a Mac' }).click();
  const setup = macs.locator('#mac-setup');
  await setup.locator('.worker-mac input').first().check();
  await setup.locator('input[placeholder="/Users/you/projects/app"]').fill('/Users/drodio/Projects/shop-app');
  await setup.getByRole('button', { name: 'Check this Mac' }).click();
  await setup.getByRole('button', { name: 'Set up this Mac' }).click();
  await setup.getByRole('button', { name: /^Sign in to Claude/ }).click();
  await setup.locator('input[aria-label="Claude sign-in code"]').fill('demo-code');
  await setup.getByRole('button', { name: 'Complete Claude sign-in' }).click();
  const codex = setup.getByRole('button', { name: /^Sign in to Codex/ });
  await codex.waitFor({ timeout: 15000 });
  await codex.click();
  const step = setup.locator('.worker-signin');
  await step.locator('.worker-code').waitFor({ timeout: 15000 });
  // A check is now under way (held 3 s): the step's link and Copy buttons stay usable.
  await page.waitForTimeout(2600);
  const text = await step.innerText();
  console.log(JSON.stringify(text));
  await step.screenshot({ path: `${out}/worker-codex-signin-${tag}.png` });
  if (tag === 'after') {
    assert.match(text, /in your browser on this Mac/);
    assert.equal(await step.locator('.worker-code-copy').count(), 1);
    assert.equal(await step.locator('.worker-mac-copy').count(), 1);
    const before = await page.evaluate(() => (window.__opened ?? []).length);
    const reopen = step.getByRole('button', { name: 'Open the sign-in page again' });
    assert.equal(await reopen.isDisabled(), false, 'the link waits for no check');
    await reopen.click();
    const opened = await page.evaluate(() => window.__opened ?? []);
    assert.equal(opened.length, before + 1);
    assert.equal(opened.at(-1), 'https://auth.openai.com/codex/device');
  }
  assert.deepEqual(errors, []);
  console.log('worker sign-in: ok');
} finally {
  await browser.close();
}
