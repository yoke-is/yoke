// Run with: python3 scripts/check-ui.py -- node dev/hideSensitive.check.mjs OUT_DIR
// Hide sensitive data in the Share dialog of a task, a message and an epic: there, ticked, for anyone
// with the link; not there for project members; and a message's link made again when it changes.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Start this check with scripts/check-ui.py.');
const out = process.argv[2];
assert.ok(out, 'Pass a directory for the screenshots.');
await mkdir(out, { recursive: true });
const mock = new URL(process.env.YOKE_MOCK_URL);
mock.search = new URLSearchParams({ signedin: '1', silent: '1', relay: 'up', update: 'none' });

const items = {
  task: { kind: 'task', id: 'fixture-task', title: 'Rotate the staging keys', text: 'Move the deploy key to the vault.' },
  message: { kind: 'message', id: '01HIDEFIXTURE', title: 'Message', text: 'Mail the review notes to the team before Friday.', author: 'Host' },
  epic: { kind: 'epic', id: 'fixture-epic', title: 'Launch review', text: 'Everything the launch needs.' },
};

const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, colorScheme: 'light' });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: mock.origin });
  await context.route('**/*', route =>
    new URL(route.request().url()).origin === mock.origin ? route.continue() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(mock.href);
  await page.locator('html[data-mock-ready]').waitFor();
  // Kept on window: waitForFunction takes an async predicate's promise as true, and never waits.
  await page.evaluate(async () => { window.__app = (await import('/src/app.ts')).state; });
  await page.waitForFunction(() => window.__app.loaded);
  await page.evaluate(async items => {
    const { state } = await import('/src/app.ts');
    const { loadPerson } = await import('/src/signin.ts');
    const { itemSharePublisher } = await import('/src/itemSharePublisher.ts');
    const { observeStop } = await import('/src/stopSignal.ts');
    await loadPerson();
    observeStop(false);
    const project = state.projects[0].id;
    for (const [name, item] of Object.entries(items)) {
      const entry = document.createElement('button');
      entry.textContent = 'Share fixture ' + name;
      entry.addEventListener('click', () => {
        state.selected = project;
        state.mode = { kind: 'view' };
        itemSharePublisher.open({ project, ...item }, entry);
      });
      document.body.append(entry);
    }
  }, items);

  const dialog = page.getByRole('dialog', { name: 'Share a secret link' });
  const button = name => dialog.getByRole('button', { name, exact: true });
  const hide = dialog.getByRole('checkbox', { name: 'Hide sensitive data', exact: true });
  const visibility = dialog.getByRole('combobox', { name: 'Visibility', exact: true });
  const link = dialog.getByRole('textbox', { name: 'Secret link', exact: true });
  const status = dialog.getByRole('status');
  const open = async name => {
    await page.getByRole('button', { name: 'Share fixture ' + name, exact: true }).click();
    await dialog.waitFor();
    await button('Copied').waitFor();
  };
  const shot = async name => {
    await page.mouse.move(0, 0);
    await page.screenshot({ path: join(out, name) });
  };

  for (const name of Object.keys(items)) {
    await open(name);
    if (await visibility.inputValue() === 'members') {
      await visibility.selectOption('anyone');
      await hide.waitFor();
    }
    assert.equal(await visibility.inputValue(), 'anyone');
    assert.equal(await hide.isChecked(), true, `${name}: ticked by default for anyone with the link`);
    await shot(`hide-sensitive-${name}-anyone.png`);
    await button('What Hide sensitive data hides').click();
    await dialog.getByText('It can miss some.', { exact: false }).waitFor();
    await button('Close').click();
  }

  // For project members the checkbox isn't there at all.
  await open('task');
  await visibility.selectOption('members');
  await status.getByText('Visibility updated.').waitFor();
  assert.equal(await hide.count(), 0, 'no checkbox for project members');
  await shot('hide-sensitive-task-members.png');
  await button('Close').click();

  // A message's link can't be sealed again in place: changing Hide makes a new one.
  await open('message');
  const before = await link.inputValue();
  await hide.uncheck();
  await status.getByText('Made a new link for this. The old one no longer opens.').waitFor();
  assert.notEqual(await link.inputValue(), before);
  assert.equal(await hide.isChecked(), false);
  await shot('hide-sensitive-message-new-link.png');
  await button('Close').click();

  assert.deepEqual(errors, []);
  console.log('hide sensitive data check passed');
} finally {
  await browser.close();
}
