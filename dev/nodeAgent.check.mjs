// Headless check of Add agents → "Run it on this Mac's Yoke node": offered for a Claude agent in a
// project on this Mac, off by default, and when ticked Add starts the agent through the node,
// which then shows under Agents with its state and its own Stop; one that may not have started
// offers Stop too, when it has a tag of its own to be found by.
//   python3 scripts/check-ui.py -- node dev/nodeAgent.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(process.env.YOKE_MOCK_URL);
  await page.locator('html[data-mock-ready]').waitFor();

  await page.locator('.panel-add-agent').click();
  const dialog = page.getByRole('dialog', { name: 'Add agents' });
  await dialog.locator('.where-here').click();
  await dialog.locator('.type-tile', { hasText: 'Codex' }).click();
  await dialog.locator('form.hire').waitFor();
  assert.equal(await dialog.locator('.hire-node').count(), 0, 'only Claude runs on the node for now');

  await dialog.locator('.type-tile', { hasText: 'Claude' }).first().click();
  const node = dialog.locator('.hire-node input');
  await node.waitFor();
  assert.equal(await node.isChecked(), false);
  await page.screenshot({ path: `${out}/1-offered.png` });

  await node.check();
  assert.equal(await dialog.getByLabel('Account', { exact: true }).isVisible(), false, 'the node runs on this Mac\'s own login');
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await dialog.locator('.hire-status', { hasText: "on this Mac's node" }).waitFor();
  await dialog.locator('form.hire').screenshot({ path: `${out}/2-started.png` });
  await page.keyboard.press('Escape');

  // The agent shows under Agents, with its state and its own Stop.
  const row = page.locator('.node-agents .node-agent');
  await row.filter({ hasText: 'Running' }).waitFor();
  assert.equal(await row.count(), 1);
  await page.locator('.node-agents').screenshot({ path: `${out}/3-listed.png` });
  await page.locator('aside.panel').screenshot({ path: `${out}/4-panel.png` });
  await row.locator('.node-agent-row-stop').click();
  await row.filter({ hasText: 'Stopped' }).waitFor();
  assert.equal(await row.locator('.node-agent-row-stop').count(), 0, 'a stopped agent offers no Stop');
  await page.locator('.node-agents').screenshot({ path: `${out}/5-stopped.png` });

  // One that may not have started offers Stop too: the node ends whatever carries its tag.
  await page.goto(`${process.env.YOKE_MOCK_URL}?nodeagents=unconfirmed`);
  await page.locator('html[data-mock-ready]').waitFor();
  const maybe = page.locator('.node-agents .node-agent', { hasText: 'Atlas' });
  const untagged = page.locator('.node-agents .node-agent', { hasText: 'Birch' });
  await maybe.filter({ hasText: 'May not have started' }).waitFor();
  await untagged.filter({ hasText: 'May not have started' }).waitFor();
  assert.equal(await untagged.locator('.node-agent-row-stop').count(), 0, 'Stop can\'t find what an agent with no tag of its own left');
  await page.locator('.node-agents').screenshot({ path: `${out}/6-may-not-have-started.png` });
  await maybe.locator('.node-agent-row-stop').click();
  await maybe.filter({ hasText: 'Stopped' }).waitFor();
  await page.locator('.node-agents').screenshot({ path: `${out}/7-stopped.png` });

  // A node that died can't list its agents, and they can outlive it.
  await page.goto(`${process.env.YOKE_MOCK_URL}?nodeagents=failed`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.locator('.node-agents', { hasText: "can't be read now, so some may still be running, and whether their work is saved couldn't be checked" }).waitFor();
  await page.locator('.node-agents').screenshot({ path: `${out}/8-unread.png` });

  assert.deepEqual(errors, []);
  console.log('node agent check: ok');
} finally {
  await browser.close();
}
