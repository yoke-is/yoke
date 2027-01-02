// Run with: python3 scripts/check-ui.py -- node dev/madeBeforeHide.check.mjs OUT_DIR
// Links for anyone made before Hide sensitive data: one notice above the window lists them, each
// with Revoke; a message link's Share dialog says so in place of the checkbox; Revoke takes only the
// one pressed, and nothing goes before a press.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Start this check with scripts/check-ui.py.');
const out = process.argv[2];
assert.ok(out, 'Pass a directory for the screenshots.');
await mkdir(out, { recursive: true });
const mock = new URL(process.env.YOKE_MOCK_URL);
mock.search = new URLSearchParams({ signedin: '1', silent: '1', relay: 'up', update: 'none', madebefore: '1' });

const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, colorScheme: 'light' });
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
  const shot = async name => {
    await page.mouse.move(0, 0);
    await page.screenshot({ path: join(out, name) });
  };

  const notice = page.getByRole('region', { name: 'Links made before Hide sensitive data' });
  await notice.getByText('These 2 links were made before Hide sensitive data and still show their original text', { exact: false }).waitFor();
  const rows = notice.locator('.made-before-row');
  assert.deepEqual(await rows.allTextContents(), [`${await page.evaluate(async () => (await import('/src/app.ts')).state.projects[0].name)}: message msg-01MADEBEFORE0000000000HIDERevoke`, `${await page.evaluate(async () => (await import('/src/app.ts')).state.projects[0].name)}: task-mb1Revoke`]);
  await shot('made-before-notice.png');

  // The message's own Share dialog says so instead of offering the checkbox.
  await page.evaluate(async () => {
    const { state } = await import('/src/app.ts');
    const { loadPerson } = await import('/src/signin.ts');
    const { itemSharePublisher } = await import('/src/itemSharePublisher.ts');
    const { observeStop } = await import('/src/stopSignal.ts');
    await loadPerson();
    observeStop(false);
    const project = state.projects[0].id;
    const entry = document.createElement('button');
    entry.textContent = 'Share the older message';
    entry.addEventListener('click', () => itemSharePublisher.open({ project, kind: 'message', id: '01MADEBEFORE0000000000HIDE', title: 'Message', text: 'Mail the notes to the team.', author: 'Host' }, entry));
    document.body.append(entry);
  });
  await page.getByRole('button', { name: 'Share the older message', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Share a secret link' });
  await dialog.getByText('Made before Hide sensitive data. This link still shows the original text', { exact: false }).waitFor();
  assert.equal(await dialog.getByRole('checkbox', { name: 'Hide sensitive data', exact: true }).count(), 0);
  await shot('made-before-message-dialog.png');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();

  // Revoke takes only the task's link.
  await rows.nth(1).getByRole('button', { name: 'Revoke', exact: true }).click();
  await notice.getByText('This link was made before Hide sensitive data and still shows its original text', { exact: false }).waitFor();
  assert.equal(await rows.count(), 1);
  await notice.getByText('Revoked. That link no longer opens.').waitFor();
  await shot('made-before-after-revoke.png');

  assert.deepEqual(errors, []);
  console.log('made before hide sensitive data check passed');
} finally {
  await browser.close();
}
