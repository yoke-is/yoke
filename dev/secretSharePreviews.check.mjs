// Run with: python3 scripts/check-ui.py -- node dev/secretSharePreviews.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright-core';
import { closeReplies, openReplies } from './threadFixture.mjs';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Start this check with check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });

const mockUrl = new URL(process.env.YOKE_MOCK_URL);
mockUrl.search = new URLSearchParams({ signedin: '1', silent: '1', update: 'none' });
const project = '01SEEDLOCAL';
const turn = '01PREVIEWFIXTURE';
const reply = '# Launch review\n\nSupport confirmed the timing.\n\n## Next steps\n\nShip the notes on Friday.';
const headers = '# Launch review\n## Next steps';
// ENGINE=webkit checks the layout in the engine the Mac app runs on; it can't grant clipboard access.
const onWebKit = process.env.ENGINE === 'webkit';
const browser = await (onWebKit ? webkit : chromium).launch({ headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, colorScheme: 'light' });
  if (!onWebKit) await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: mockUrl.origin });
  await context.route('**/*', (route) =>
    new URL(route.request().url()).origin === mockUrl.origin ? route.continue() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(({ project, turn, reply }) => {
    const at = Date.now() - 120_000;
    localStorage.setItem(`yoke-mock-thread-${project}`, JSON.stringify([
      { type: 'sent', id: turn, at, text: 'Summarise the launch review.', to: project, label: 'AD' },
      { type: 'reply', id: turn, at: at + 1000, file: 'answer.md', seq: null, is_final: true, text: reply },
    ]));
  }, { project, turn, reply });
  await page.goto(mockUrl.href);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));

  const dialog = page.getByRole('dialog', { name: 'Share a secret link', exact: true });
  const share = (scope) => scope.getByRole('button', { name: 'Secret link', exact: true });
  const close = async () => {
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
  };

  const message = (await openReplies(page, 'Summarise the launch review.')).locator(`.msg[data-msg="${turn}#0"]`);
  await message.hover();
  await share(message).click();
  await dialog.waitFor();
  const previews = dialog.locator('details');
  assert.equal(await previews.count(), 2, 'A message offers the text block and its headers');
  assert.deepEqual(await previews.evaluateAll((all) => all.map((d) => d.open)), [false, false], 'Previews start collapsed');
  for (const name of ['Share text block', 'Copy all headers']) await dialog.locator('summary', { hasText: name }).click();
  const shown = await dialog.locator('pre.secret-share-preview').allTextContents();
  assert.deepEqual(shown, [reply, headers], 'Each preview shows exactly what its Copy writes');
  for (const [label, text] of onWebKit ? [] : [['Copy text block', reply], ['Copy headers', headers]]) {
    await dialog.getByRole('button', { name: label, exact: true }).click();
    // Only a promise reads the clipboard, and waitForFunction takes a promise as true, so ask again here.
    await page.evaluate(async (text) => {
      const end = Date.now() + 10_000;
      while ((await navigator.clipboard.readText()) !== text) {
        if (Date.now() > end) throw new Error('The clipboard never held what Copy writes');
        await new Promise((again) => setTimeout(again, 50));
      }
    }, text);
  }
  await page.mouse.move(0, 0);
  await page.waitForTimeout(300);
  await dialog.screenshot({ path: join(output, 'message-dialog-previews-open.png') });
  for (const name of ['Share text block', 'Copy all headers']) await dialog.locator('summary', { hasText: name }).click();
  await page.waitForTimeout(300);
  await dialog.screenshot({ path: join(output, 'message-dialog-previews-closed.png') });
  await close();
  await closeReplies(page);

  await page.locator('.view-toggle button[aria-label^="Build"]').click();
  const drawer = page.locator('.drawer');
  await page.locator('.epic-card[data-epic="yoke-7k2"]').click();
  await share(drawer).click();
  await dialog.waitFor();
  assert.equal(await dialog.locator('details').count(), 0, 'An epic has no copy previews');
  for (const name of ['Copy text block', 'Copy headers']) {
    assert.equal(await dialog.getByRole('button', { name, exact: true }).count(), 0, `An epic has no ${name}`);
  }
  // The click that opened the dialog makes the link, so it is there to copy without another press.
  await dialog.getByRole('textbox', { name: 'Secret link', exact: true }).waitFor();
  await dialog.getByRole('button', { name: /^(Copy link|Copied)$/ }).waitFor();
  await dialog.getByText('No link yet', { exact: true }).waitFor({ state: 'hidden' });
  await page.mouse.move(0, 0);
  await dialog.screenshot({ path: join(output, 'epic-dialog-link-only.png') });
  await close();
  await drawer.getByRole('button', { name: 'Close', exact: true }).click();

  const task = 'Detect when speech starts and stops';
  await page.locator('.board-view .card', { hasText: task }).locator('button.t').click();
  await share(drawer).click();
  await dialog.waitFor();
  assert.equal(await dialog.locator('details').count(), 0, 'A task has no copy previews');
  await page.mouse.move(0, 0);
  await dialog.screenshot({ path: join(output, 'task-dialog-link-only.png') });
  await close();

  assert.deepEqual(errors, []);
  console.log('Secret link dialog: message previews match the copies; epics and tasks offer only the link.');
} finally {
  await browser.close();
}
