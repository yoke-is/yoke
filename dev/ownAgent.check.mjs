// Run with: python3 scripts/check-ui.py [--base origin/main] -- node dev/ownAgent.check.mjs OUT_DIR
// An admitted Owner of a joined project, on a Mac with projects of its own, adds an agent of
// their own: it starts on their Mac and shows in the joined project under them, with nothing
// waiting for the host. An agent on the host's Mac still waits for the host.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Start this check with check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';
const url = (q) => {
  const u = new URL(process.env.YOKE_MOCK_URL);
  u.search = new URLSearchParams({ access: 'owner', relay: 'up', silent: '1', update: 'none', ...q });
  return u.href;
};
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, colorScheme: 'light' });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const open = async (q) => {
    await page.goto(url(q));
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  };

  await open({ joined: '1', held: '1' });
  await page.locator('.sidebar').getByText('Launch', { exact: true }).first().click();
  await page.getByRole('button', { name: 'Add agents', exact: true }).first().click();
  const dialog = page.locator('.dialog');
  const mine = dialog.locator('form[aria-label="Your own agent"]');
  await mine.waitFor();
  await dialog.screenshot({ path: join(output, `own-agent-${tag}.png`), animations: 'disabled' });
  await mine.locator('[name="own-agent"]').fill('builder-sam');
  await mine.getByRole('button', { name: 'Start on this Mac' }).click();
  await mine.getByText('Started builder-sam on this Mac').waitFor();
  assert.equal(await dialog.locator('.held-agents li').count(), 0, 'nothing waits for the host');
  await dialog.screenshot({ path: join(output, `own-agent-started-${tag}.png`), animations: 'disabled' });

  // The host's Mac is a choice apart, and still waits for the host.
  await dialog.locator('.agent-there summary').click();
  const there = dialog.locator('form[aria-label="New agent"]');
  await there.locator('[name="cook"]').fill('helper');
  await there.getByRole('button', { name: 'Add', exact: true }).click();
  await dialog.locator('.held-agents li').filter({ hasText: 'helper waits' }).waitFor();
  await dialog.screenshot({ path: join(output, `own-agent-there-${tag}.png`), animations: 'disabled' });
  await page.keyboard.press('Escape');

  const row = page.locator('.owner-offer').filter({ hasText: 'builder-sam' });
  await row.waitFor();
  assert.match((await row.innerText()).replace(/\s+/g, ' '), /In this project\./);
  await page.locator('.owner-agents-group').screenshot({ path: join(output, `own-agent-listed-${tag}.png`), animations: 'disabled' });

  // A Mac with no project of its own says so.
  await open({ mode: 'guest' });
  await page.getByRole('button', { name: 'Add agents', exact: true }).first().click();
  await dialog.getByRole('button', { name: 'Add a project on this Mac' }).waitFor();
  await dialog.screenshot({ path: join(output, `own-agent-no-project-${tag}.png`), animations: 'disabled' });
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
