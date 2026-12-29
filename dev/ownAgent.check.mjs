// Run with: python3 scripts/check-ui.py [--base origin/main] -- node dev/ownAgent.check.mjs OUT_DIR
// An admitted Owner of a joined project, on a Mac with projects of its own, adds an agent of
// their own: it starts on their Mac and shows in the joined project under them, with nothing
// waiting for the host. Agents already running there show only in their own window until they add
// one. An agent on the host's Mac still waits for the host.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { openProjectMenu } from './projectMenu.mjs';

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

  await open({ joined: '1', held: '1', project: 'Launch', nodeagents: 'running' });
  await openProjectMenu(page);
  await page.getByRole('navigation', { name: 'Projects' }).locator('.proj', { has: page.locator('.name', { hasText: 'Launch' }) }).click();
  await page.locator('.app-bar h1', { hasText: 'Launch' }).waitFor();
  await page.locator('.panel-add-agent').click();
  const dialog = page.locator('.dialog');
  const mine = dialog.locator('form[aria-label="Your own agent"]');
  await mine.waitFor();
  await dialog.screenshot({ path: join(output, `own-agent-${tag}.png`), animations: 'disabled' });
  // Agents this Mac already runs are listed here alone, until the person adds one.
  const running = dialog.getByRole('list', { name: 'Your running agents' }).locator('li');
  await running.first().waitFor();
  assert.deepEqual(await running.locator('.name').allInnerTexts(), ['Atlas', 'Birch']);
  assert.ok(!['Atlas', 'Birch'].includes(await mine.locator('[name="own-agent"]').inputValue()), 'suggests a free name');
  assert.equal(await page.locator('.owner-offer').count(), 0, 'none is in the project by itself');
  await dialog.getByRole('button', { name: 'Add Atlas' }).click();
  await running.filter({ hasText: 'Sent' }).waitFor();
  await mine.locator('[name="own-agent"]').fill('builder-sam');
  await mine.getByRole('button', { name: 'Start on this Mac' }).click();
  await mine.getByText('Started builder-sam on this Mac').waitFor();
  assert.equal(await dialog.locator('.held-agents li').count(), 0, 'nothing waits for the host');
  await dialog.screenshot({ path: join(output, `own-agent-started-${tag}.png`), animations: 'disabled' });

  // The next one runs on Codex, picked with its tile.
  if (tag === 'after') {
    const kinds = mine.getByRole('list', { name: 'Kind of your agent' });
    assert.equal(await kinds.getByRole('button', { name: 'Claude' }).getAttribute('aria-pressed'), 'true');
    await kinds.getByRole('button', { name: 'Codex' }).click();
    await mine.locator('[name="own-agent"]').fill('builder-kai');
    await dialog.screenshot({ path: join(output, `own-agent-codex-${tag}.png`), animations: 'disabled' });
    await mine.getByRole('button', { name: 'Start on this Mac' }).click();
    await mine.getByText('Started builder-kai on this Mac').waitFor();
  }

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
  assert.deepEqual((await page.locator('.owner-offer .name').allInnerTexts()).sort(), ['Atlas', ...(tag === 'after' ? ['builder-kai'] : []), 'builder-sam']);
  // Each shows the kind it runs on.
  const kind = (name) => page.locator('.owner-offer').filter({ hasText: name }).locator('.kind').getAttribute('aria-label');
  assert.equal(await kind('builder-sam'), 'Claude Code');
  if (tag === 'after') assert.equal(await kind('builder-kai'), 'Codex');
  assert.match((await row.innerText()).replace(/\s+/g, ' '), /In this project\./);
  await page.locator('.owner-agents-group').screenshot({ path: join(output, `own-agent-listed-${tag}.png`), animations: 'disabled' });

  // A Mac with no project of its own says so.
  await open({ mode: 'guest' });
  await page.locator('.panel-add-agent').click();
  await dialog.getByRole('button', { name: 'Add a project on this Mac' }).waitFor();
  await dialog.screenshot({ path: join(output, `own-agent-no-project-${tag}.png`), animations: 'disabled' });
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
