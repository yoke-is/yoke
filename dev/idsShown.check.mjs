// Run with: python3 scripts/check-ui.py -- node dev/idsShown.check.mjs OUT_DIR
// A message link for anyone hidden before Hide sensitive data hid task, epic and PR numbers: the
// notice above the window lists it with Make again and Revoke, Make again opens the message's Share
// dialog and makes a new link at once, and the dialog itself offers Make link again. Nothing is made
// again before a press.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Start this check with scripts/check-ui.py.');
const out = process.argv[2];
assert.ok(out, 'Pass a directory for the screenshots.');
await mkdir(out, { recursive: true });
const mock = new URL(process.env.YOKE_MOCK_URL);
mock.search = new URLSearchParams({ signedin: '1', silent: '1', relay: 'up', update: 'none', idsshown: '1' });
const MESSAGE = '01IDSSHOWN0000000000000000';

const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, colorScheme: 'light' });
  await context.route('**/*', route =>
    new URL(route.request().url()).origin === mock.origin ? route.continue() : route.abort());
  const errors = [];
  const open = async () => {
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(mock.href);
    await page.locator('html[data-mock-ready]').waitFor();
    // Kept on window: waitForFunction takes an async predicate's promise as true, and never waits.
    await page.evaluate(async () => { window.__app = (await import('/src/app.ts')).state; });
    await page.waitForFunction(() => window.__app.loaded);
    await page.evaluate(async () => {
      const { loadPerson } = await import('/src/signin.ts');
      const { observeStop } = await import('/src/stopSignal.ts');
      await loadPerson();
      observeStop(false);
    });
    return page;
  };
  const shot = async (page, name) => {
    await page.mouse.move(0, 0);
    await page.screenshot({ path: join(out, name) });
  };
  const linkNow = page => page.evaluate(async (id) => {
    const { call, state } = await import('/src/app.ts');
    return call('item_share_get', { id: state.projects[0].id, target: { kind: 'message', id } });
  }, MESSAGE);

  // The notice lists the link with what it still shows, and Make again beside Revoke.
  let page = await open();
  const name = await page.evaluate(async () => (await import('/src/app.ts')).state.projects[0].name);
  const before = await linkNow(page);
  assert.equal(before.ids_shown, true);
  const notice = page.getByRole('region', { name: 'Links made before Hide sensitive data' });
  await notice.getByText('This message link was made before Hide sensitive data hid task, epic and PR numbers and still shows them to anyone who has it. Make it again to hide them, or revoke it.', { exact: true }).waitFor();
  const row = notice.locator('.made-before-row');
  assert.deepEqual(await row.allTextContents(), [`${name}: message msg-${MESSAGE}still shows task, epic and PR numbersMake againRevoke`]);
  assert.deepEqual(await linkNow(page), before, 'nothing is made again before a press');
  await shot(page, 'ids-shown-notice.png');

  // Make again opens the message and its dialog, which makes the new link at once.
  await row.getByRole('button', { name: 'Make again', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Share a secret link' });
  await dialog.getByText('Made a new link with task, epic and PR numbers hidden. The old one no longer opens.', { exact: true }).waitFor();
  const after = await linkNow(page);
  assert.notEqual(after.url, before.url);
  assert.ok(!after.ids_shown && after.hide && after.visibility === 'anyone', JSON.stringify(after));
  assert.equal(await dialog.getByRole('textbox', { name: 'Secret link' }).inputValue(), after.url);
  assert.equal(await dialog.locator('.ids-shown').count(), 0);
  assert.equal(await page.locator(`.msg[data-msg="${MESSAGE}"]`).count(), 1);
  await shot(page, 'ids-shown-made-again.png');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await notice.waitFor({ state: 'detached' });
  await page.close();

  // The message's own Share dialog says so and offers the press there too.
  page = await open();
  const first = await linkNow(page);
  await page.evaluate(async (id) => {
    const { state } = await import('/src/app.ts');
    const { itemSharePublisher } = await import('/src/itemSharePublisher.ts');
    const project = state.projects[0].id;
    const entry = document.createElement('button');
    entry.textContent = 'Share the message';
    entry.addEventListener('click', () => itemSharePublisher.open({ project, kind: 'message', id, title: 'Message', text: 'Ship task-mb2 once PR 41 is merged.', author: 'Host' }, entry));
    document.body.append(entry);
  }, MESSAGE);
  await page.getByRole('button', { name: 'Share the message', exact: true }).click();
  const shared = page.getByRole('dialog', { name: 'Share a secret link' });
  await shared.getByText('Made before Hide sensitive data hid task, epic and PR numbers, so this link still shows them. Make it again to hide them: the old link stops opening.', { exact: true }).waitFor();
  assert.equal(await shared.getByRole('checkbox', { name: 'Hide sensitive data', exact: true }).isChecked(), true);
  await shot(page, 'ids-shown-dialog.png');
  await shared.getByRole('button', { name: 'Make link again', exact: true }).click();
  await shared.getByText('Made a new link with task, epic and PR numbers hidden. The old one no longer opens.', { exact: true }).waitFor();
  const made = await linkNow(page);
  assert.notEqual(made.url, first.url);
  assert.ok(!made.ids_shown, JSON.stringify(made));
  assert.equal(await shared.locator('.ids-shown').count(), 0);

  assert.deepEqual(errors, []);
  console.log('ok: ids-shown notice, Make again and the dialog');
} finally {
  await browser.close();
}
