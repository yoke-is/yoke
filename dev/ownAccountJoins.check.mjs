// Run with: python3 scripts/check-ui.py -- node dev/ownAccountJoins.check.mjs OUT_DIR
// An invited Admin on a Mac where nobody is signed in to Claude or Codex: in the shared project they
// open Add agents, pick one, sign in and press Start, and the agent joins under them. They choose no
// folder, make no project and wait for no one. Saves pictures, and a recording as own-account.webm.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Start this check with check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ headless: true });

/** The whole path for `kind`, on a page `name` that is `width` wide in `scheme`. */
async function joins({ name, kind, width, height, scheme, record }) {
  const size = { width, height };
  const context = await browser.newContext({ viewport: size, deviceScaleFactor: record ? 1 : 2, colorScheme: scheme, ...(record ? { recordVideo: { dir: output, size } } : {}) });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const look = () => page.waitForTimeout(record ? 1500 : 0);
  const shot = (step) => (record ? null : page.screenshot({ path: join(output, `own-account-${name}-${step}.png`), animations: 'disabled' }));
  const url = new URL(process.env.YOKE_MOCK_URL);
  url.search = new URLSearchParams({ mode: 'guest', access: 'owner', relay: 'up', silent: '1', update: 'none', nologin: '1' });
  await page.goto(url.href);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await look();
  // At phone width the panel's button is off screen, so the page's own handler is used.
  await page.locator('.panel-add-agent').first().evaluate((b) => b.click());
  const form = page.locator('form[aria-label="Your own agent"]');
  const start = form.getByRole('button', { name: 'Start on this Mac' });
  await form.getByText("You aren't signed in to Claude on this Mac.").waitFor();
  assert.ok(await start.isDisabled(), 'nothing starts on an account they have not seen');
  assert.equal(await form.locator('[name="own-project"] option:checked').innerText(), 'A new folder for Shared project');
  await form.getByRole('button', { name: 'Choose a folder on this Mac' }).waitFor();
  await shot('signed-out');
  await look();
  await form.getByRole('list', { name: 'Kind of your agent' }).getByRole('button', { name: kind }).click();
  await form.getByRole('button', { name: 'Open in browser' }).waitFor();
  await form.locator('.signin').scrollIntoViewIfNeeded();
  await shot('signing-in');
  await look();
  if (kind === 'Codex') {
    await form.getByLabel('Account name').fill('new@example.com');
    await look();
    await form.getByRole('button', { name: 'Save account' }).click();
  } else {
    await form.getByLabel('Code from the sign-in page').fill('made-up');
    await form.getByRole('button', { name: 'Send code' }).click();
  }
  await form.getByText('Saved new@example.com. Press Start on this Mac').waitFor();
  await page.waitForFunction(() => !document.querySelector('form[aria-label="Your own agent"] [type="submit"]').disabled);
  assert.match(await form.locator('[name="account"] option:checked').innerText(), /^new@example\.com/);
  const fits = await page.locator('.dialog').evaluate((d) => d.scrollWidth - d.clientWidth);
  assert.ok(fits <= 0, `the dialog is ${fits}px too wide`);
  await shot('signed-in');
  await look();
  await form.locator('[name="own-agent"]').fill('scout');
  await start.click();
  await form.getByText('Started scout on this Mac').waitFor();
  assert.equal(await page.locator('.held-agents li').count(), 0, 'nothing waits for the host');
  await look();
  await page.keyboard.press('Escape');
  const row = page.locator('.owner-offer').filter({ hasText: 'scout' });
  await row.waitFor({ state: 'attached' });
  assert.equal(await row.locator('.kind').getAttribute('aria-label'), kind === 'Codex' ? 'Codex' : 'Claude Code');
  await shot('joined');
  await look();
  assert.deepEqual(errors, []);
  await context.close();
  if (record) await page.video().saveAs(join(output, 'own-account.webm'));
}

try {
  const desk = { width: 1280, height: 900 };
  await Promise.all([
    joins({ name: 'light', kind: 'Claude', scheme: 'light', ...desk }),
    joins({ name: 'dark', kind: 'Codex', scheme: 'dark', ...desk }),
    joins({ name: 'phone', kind: 'Claude', scheme: 'light', width: 390, height: 844 }),
    joins({ name: 'recording', kind: 'Claude', scheme: 'light', record: true, ...desk }),
  ]);
  console.log('ok');
} finally {
  await browser.close();
}
