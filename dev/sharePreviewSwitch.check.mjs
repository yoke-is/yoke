// Run with: python3 scripts/check-ui.py -- node dev/sharePreviewSwitch.check.mjs [OUT_DIR for screenshots]
// A message's Share dialog offers "Show a preview when pasted", off for a new link; turning it on and
// off again goes through the Mac, and a task's dialog has no such switch.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Start this check with scripts/check-ui.py.');
const out = process.argv[2];
const mock = new URL(process.env.YOKE_MOCK_URL);
mock.search = new URLSearchParams({ signedin: '1', silent: '1', relay: 'up', update: 'none' });
const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: mock.origin });
  await context.route('**/*', route =>
    new URL(route.request().url()).origin === mock.origin ? route.continue() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  const turn = '01PREVIEWSWITCH';
  await page.addInitScript(turn => {
    localStorage.setItem('yoke-mock-thread-01SEEDLOCAL', JSON.stringify([
      { type: 'sent', id: turn, at: Date.now() - 120_000, text: 'Ship the release notes before the demo.', to: '01SEEDLOCAL', label: 'AD' },
    ]));
  }, turn);
  await page.goto(mock.href);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.waitForFunction(async () => (await import('/src/app.ts')).state.loaded);
  // Every call the window makes to the Mac for the preview, with what it carries.
  await page.evaluate(async () => {
    const { setView } = await import('/src/app.ts');
    setView('chat');
    const { loadPerson } = await import('/src/signin.ts');
    await loadPerson();
    const internals = window.__TAURI_INTERNALS__;
    const invoke = internals.invoke.bind(internals);
    window.previewCalls = [];
    internals.invoke = (cmd, args, options) => {
      if (cmd === 'item_share_create' || cmd === 'item_share_preview') window.previewCalls.push([cmd, args]);
      return invoke(cmd, args, options);
    };
  });

  const message = page.locator(`.msg.me[data-msg="${turn}"]`);
  await message.hover();
  await message.getByRole('button', { name: 'Secret link', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Share a secret link' });
  await dialog.getByRole('button', { name: 'Copied', exact: true }).waitFor();
  const toggle = dialog.getByRole('switch', { name: 'Show a preview when pasted' });
  assert.equal(await toggle.isChecked(), false, 'a new link shows no preview');
  assert.equal(await toggle.isEnabled(), true);
  await dialog.getByText('Nothing of this item is sent unencrypted.').waitFor();
  if (out) await dialog.screenshot({ path: `${out}/preview-switch-off.png` });

  await toggle.click();
  await dialog.getByRole('status').getByText('Preview on.').waitFor();
  assert.equal(await toggle.isChecked(), true);
  await dialog.getByText("Yoke's server keeps them unencrypted", { exact: false }).waitFor();
  if (out) await dialog.screenshot({ path: `${out}/preview-switch-on.png` });
  await toggle.click();
  await dialog.getByRole('status').getByText('Preview off.').waitFor();
  assert.equal(await toggle.isChecked(), false);

  const calls = await page.evaluate(() => window.previewCalls);
  assert.deepEqual(calls.map(([cmd]) => cmd), ['item_share_create', 'item_share_preview', 'item_share_preview']);
  assert.equal('author' in calls[0][1], false, 'making the link sends no sender');
  assert.equal(calls[1][1].on, true);
  assert.equal(calls[1][1].text, 'Ship the release notes before the demo.');
  assert.ok(calls[1][1].author, 'the sender as the chat names them');
  assert.deepEqual(Object.keys(calls[2][1]).sort(), ['id', 'on', 'target'], 'off sends no words');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  console.log(`PASS preview switch: off for a new link, on and off through the Mac, sender "${calls[1][1].author}".`);
} finally {
  await browser.close();
}
