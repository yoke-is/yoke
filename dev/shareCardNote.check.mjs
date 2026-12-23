// Run with: python3 scripts/check-ui.py -- node dev/shareCardNote.check.mjs [OUT_DIR for screenshots]
// A message's Share dialog says its link's card shows the sender and first words, with no switch,
// and the window asks the Mac to make the link with that sender.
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
  const turn = '01CARDNOTE';
  await page.addInitScript(turn => {
    localStorage.setItem('yoke-mock-thread-01SEEDLOCAL', JSON.stringify([
      { type: 'sent', id: turn, at: Date.now() - 120_000, text: 'Ship the release notes before the demo.', to: '01SEEDLOCAL', label: 'AD' },
    ]));
  }, turn);
  await page.goto(mock.href);
  await page.locator('html[data-mock-ready]').waitFor();
  // Kept on window: waitForFunction takes an async predicate's promise as true, and never waits.
  await page.evaluate(async () => { window.__app = (await import('/src/app.ts')).state; });
  await page.waitForFunction(() => window.__app.loaded);
  await page.evaluate(async () => {
    const { setView } = await import('/src/app.ts');
    setView('chat');
    const { loadPerson } = await import('/src/signin.ts');
    await loadPerson();
    const internals = window.__TAURI_INTERNALS__;
    const invoke = internals.invoke.bind(internals);
    window.createCalls = [];
    internals.invoke = (cmd, args, options) => {
      if (cmd === 'item_share_create') window.createCalls.push(args);
      return invoke(cmd, args, options);
    };
  });

  const message = page.locator(`.msg.me[data-msg="${turn}"]`);
  await message.hover();
  await message.getByRole('button', { name: 'Secret link', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Share a secret link' });
  await dialog.getByRole('button', { name: 'Copied', exact: true }).waitFor();
  await dialog.getByText("isn't encrypted: anyone who sees the link can read it.", { exact: false }).waitFor();
  assert.equal(await dialog.getByRole('switch').count(), 0, 'no switch: every message link has its preview');
  if (out) await dialog.screenshot({ path: `${out}/share-dialog-card-note.png` });

  const calls = await page.evaluate(() => window.createCalls);
  assert.deepEqual(calls.map(c => !!c.address), [true, false], 'the address first, then the item');
  assert.equal(calls[0].target.kind, 'message');
  assert.ok(calls[0].author, 'the sender as the chat names them');
  assert.equal(calls[0].text, 'Ship the release notes before the demo.');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  console.log(`PASS share dialog: the card note shows, no switch, link made with sender "${calls[0].author}".`);
} finally {
  await browser.close();
}
