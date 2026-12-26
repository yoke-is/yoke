// Headless check of the finished Mac setup in the mock: once agents run there it offers Connect AI
// providers and Connect existing agents for that Mac, each opens its part of Add agents over
// Settings, an agent added there is hired in that Mac's swarm, and closing returns to setup.
//   python3 scripts/check-ui.py -- node dev/workerAddAgents.check.mjs OUT_DIR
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
  await page.goto(`${process.env.YOKE_MOCK_URL}?worker-one-mac&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await openSettings(page);
  const macs = page.locator('section.macs-section');
  await macs.getByRole('button', { name: 'Add a Mac' }).click();
  const setup = macs.locator('#mac-setup');
  await setup.locator('.worker-mac input').first().check();
  await setup.getByLabel('Project folder on that Mac').fill('/Users/drodio/Projects/shop-app');
  await setup.getByRole('button', { name: 'Check this Mac' }).click();
  await setup.getByRole('button', { name: 'Set up this Mac' }).click();
  await setup.getByRole('button', { name: /^Sign in to Claude/ }).click();
  await setup.locator('input[aria-label="Claude sign-in code"]').fill('demo-code');
  await setup.getByRole('button', { name: 'Complete Claude sign-in' }).click();
  await setup.getByRole('button', { name: /^Sign in to Codex/ }).click();
  await setup.getByText('Worker agents are running').waitFor({ timeout: 15000 });
  await setup.screenshot({ path: `${out}/worker-running-${tag}.png` });
  if (tag === 'before') process.exitCode = (await setup.locator('.worker-more').count()) ? 0 : 1;
  else {
    const dialog = page.locator('.dialog');
    const providers = setup.getByRole('button', { name: 'Connect AI providers' });
    await providers.click();
    await dialog.waitFor();
    assert.match(await dialog.getAttribute('aria-label'), /^Add agents on /);
    assert.equal(await page.locator('nav.settings-nav').count(), 1, 'Settings stays under it');
    assert.deepEqual(await dialog.locator('.type-tile').allInnerTexts().then((t) => t.map((x) => x.trim().split('\n')[0])), ['Claude', 'Codex', 'Session']);
    await page.screenshot({ path: `${out}/worker-add-providers-${tag}.png` });
    await dialog.locator('.type-tile').filter({ hasText: 'Codex' }).click();
    const hire = dialog.locator('form.hire');
    await hire.waitFor();
    await hire.locator('button[type=submit]').click();
    await dialog.getByText(/^Added \w+\./).waitFor();
    assert.equal(await dialog.getByText('Open the Codex app').count(), 0, "this Mac's app isn't offered for the other one");
    await page.screenshot({ path: `${out}/worker-added-codex-${tag}.png` });
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });

    await setup.getByRole('button', { name: 'Connect existing agents' }).click();
    const form = dialog.locator('form[aria-label="Connect a session"]');
    const name = form.getByLabel('Name', { exact: true });
    await name.waitFor();
    assert.equal(await name.evaluate((e) => e === document.activeElement), true, 'the name is ready to type');
    await name.fill('Dragon');
    await form.getByRole('button', { name: 'Connect' }).click();
    const code = form.locator('code');
    await code.waitFor();
    assert.match(await code.innerText(), /^claude mcp add .* -- \S*yoke-session --project 01WORKERMAC --name Dragon$/);
    assert.match(await form.innerText(), /working folder on Pool-House-iMac\.local/);
    await page.screenshot({ path: `${out}/worker-add-session-${tag}.png` });
    await form.locator('.session-runs-on').selectOption('here');
    await page.waitForFunction(() => document.querySelector('.dialog code')?.textContent?.includes('ssh -T'));
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await setup.getByRole('button', { name: 'Connect existing agents' }).isVisible(), true, 'setup is still there');
  }
  assert.deepEqual(errors, []);
  console.log('worker add agents: ok');
} finally {
  await browser.close();
}
