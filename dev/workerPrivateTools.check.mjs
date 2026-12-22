// Headless check of Add a Mac in the mock: once setup installs the tools, the rows that run from
// Yoke's own copy say "installed for Yoke", with the folder on hover; a tool already on the Mac doesn't.
//   python3 scripts/check-ui.py -- node dev/workerPrivateTools.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { openSettings } from './settings.mjs';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `${process.env.SHOT_TAG}-` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const failed of [false, true]) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?update=none${failed ? "&worker-app-failed" : ""}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await openSettings(page);
    const macs = page.locator('section.macs-section');
    await macs.getByRole('button', { name: 'Add a Mac' }).click();
    const setup = macs.locator('#mac-setup');
    await setup.waitFor();
    const typeIt = setup.getByRole('button', { name: 'Type its address instead' });
    if (await typeIt.isVisible()) await typeIt.click();
    const inputs = setup.locator('input[type="text"]:visible, input:not([type]):visible');
    for (const [i, v] of ['mac-mini.local', '/Users/dana/project', 'Studio'].entries()) if (!(await inputs.nth(i).inputValue())) await inputs.nth(i).fill(v);
    await setup.getByRole('button', { name: 'Check this Mac' }).click();
    await setup.getByRole('button', { name: 'Set up this Mac' }).click();
    await setup.locator('.worker-tools li', { hasText: 'Supervisor' }).locator('.worker-ready').waitFor();
    const rows = await setup.locator('.worker-tools li').allTextContents();
    console.log('rows:', JSON.stringify(rows));
    if (!tag.startsWith('before')) {
      assert.deepEqual(rows, ['ReadyCodex · installed for Yoke', 'ReadyRust', 'ReadyNode.js · installed for Yoke', 'ReadySwarm engine · installed for Yoke', 'ReadySession host · installed for Yoke', 'ReadySupervisor · installed for Yoke', 'ReadyTask tracker · installed for Yoke', failed ? "Not installedYoke app · agents don't need it; get it from yoke.is on that Mac if you want it there" : 'ReadyYoke app']);
      assert.equal(await setup.locator('.worker-private').first().getAttribute('title'), '~/.local/share/yoke-worker');
  }
    await setup.locator('.worker-tools').scrollIntoViewIfNeeded();
    await setup.screenshot({ path: `${out}/${tag}worker-tools${failed ? "-app-failed" : ""}.png` });
    assert.deepEqual(errors, []);
  }
  console.log('ok');
} finally {
  await browser.close();
}
