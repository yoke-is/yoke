// Headless check of the finished Mac setup in the mock: once agents run there it offers Connect AI
// providers and Connect existing agents for that Mac, each opens its part of Add agents over
// Settings, an agent added there is hired in that Mac's swarm, and closing returns to setup.
//   python3 scripts/check-ui.py -- node dev/workerAddAgents.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { openSettings } from './settings.mjs';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
for (const engine of [chromium, webkit]) {
  const shot = `${engine.name()}-${tag}`;
  const browser = await engine.launch({ headless: true, ...(engine === chromium && process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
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
    await setup.getByLabel('Project folder on that Mac').fill('/Users/marlow/Projects/shop-app');
    await setup.getByRole('button', { name: 'Check this Mac' }).click();
    await setup.getByRole('button', { name: 'Set up this Mac' }).click();
    await setup.getByRole('button', { name: /^Sign in to Claude/ }).click();
    await setup.locator('input[aria-label="Claude sign-in code"]').fill('demo-code');
    await setup.getByRole('button', { name: 'Complete Claude sign-in' }).click();
    await setup.getByRole('button', { name: /^Sign in to Codex/ }).click();
    await setup.getByText('Worker agents are running').waitFor({ timeout: 15000 });
    await setup.screenshot({ path: `${out}/worker-running-${shot}.png` });
    if (tag === 'before') process.exitCode = (await setup.locator('.worker-more').count()) ? 0 : 1;
    else {
      const dialog = page.locator('.dialog');
      const providers = setup.getByRole('button', { name: 'Connect AI providers' });
      await providers.click();
      await dialog.waitFor();
      assert.match(await dialog.getAttribute('aria-label'), /^Connect your Claude Code or Codex subscription on /);
      assert.equal(await page.locator('nav.settings-nav').count(), 1, 'Settings stays under it');
      assert.deepEqual(await dialog.locator('.type-tile').allInnerTexts().then((t) => t.map((x) => x.trim().split('\n')[0])), ['Claude', 'Codex', 'Session']);
      await page.screenshot({ path: `${out}/worker-add-providers-${shot}.png` });
      await dialog.locator('.type-tile').filter({ hasText: 'Codex' }).click();
      const hire = dialog.locator('form.hire');
      await hire.waitFor();
      await hire.locator('button[type=submit]').click();
      await dialog.getByText(/^Added \w+\./).waitFor();
      assert.equal(await dialog.getByText('Open the Codex app').count(), 0, "this Mac's app isn't offered for the other one");
      await page.screenshot({ path: `${out}/worker-added-codex-${shot}.png` });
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
      assert.match(await form.innerText(), /working folder on Sunroom-iMac\.local/);
      const said = await form.locator('.hire-status').innerText();
      const macName = said.match(/Agents on (.+) can address it/)[1];
      assert.ok(said.includes(`choose Open its chat in the ⋯ menu beside ${macName} in the Agents panel. That chat’s Agents panel lists it under Sessions.`), said);
      await page.screenshot({ path: `${out}/worker-add-session-${shot}.png` });
      await form.locator('.session-runs-on').selectOption('here');
      await page.waitForFunction(() => document.querySelector('.dialog code')?.textContent?.includes('ssh -T'));
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });
      assert.equal(await setup.getByRole('button', { name: 'Connect existing agents' }).isVisible(), true, 'setup is still there');
      // Where the message said to look, the session is listed with its menu.
      await page.keyboard.press('Escape');
      await page.locator('nav.settings-nav').waitFor({ state: 'detached' });
      // The mock has another Mac of the same name, so its row is found by its host.
      const mac = page.locator('.remote-mac').filter({ has: page.locator('[title^="Sunroom-iMac.local"]') });
      await mac.hover();
      await mac.getByRole('button', { name: `More for ${macName}` }).click();
      await mac.getByRole('menuitem', { name: 'Open its chat' }).click();
      const sessions = page.locator('.panel .session-group');
      await sessions.getByRole('button', { name: 'More for Dragon' }).click();
      assert.equal(await sessions.getByRole('menuitem', { name: 'Setup command' }).count(), 1);
      assert.equal(await sessions.getByRole('menuitem', { name: 'Disconnect' }).count(), 1);
      await page.screenshot({ path: `${out}/worker-session-listed-${shot}.png` });
    }
    assert.deepEqual(errors, []);
    console.log(`worker add agents, ${engine.name()}: ok`);
  } finally {
    await browser.close();
  }
}
