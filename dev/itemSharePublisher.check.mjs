// Run with: python3 scripts/check-ui.py -- node dev/itemSharePublisher.check.mjs [OUT_DIR for screenshots]
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Start this check with scripts/check-ui.py.');
const out = process.argv[2];
const mock = new URL(process.env.YOKE_MOCK_URL);
mock.search = new URLSearchParams({ signedin: '1', silent: '1', relay: 'up', update: 'none' });
mock.searchParams.set('pause-app-mode', '1');
const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: mock.origin });
  await context.route('**/*', route =>
    new URL(route.request().url()).origin === mock.origin ? route.continue() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  const openAfterModeCheck = async (view, url) => {
    await view.goto(url.href);
    await view.locator('html[data-mock-ready][data-app-mode-paused]').waitFor();
    assert.equal(await view.locator('#app .window').count(), 0,
      'The project window waits for app mode before the publisher can trigger a render.');
    await view.evaluate(() => window.dispatchEvent(new Event('release-mock-app-mode')));
  };
  const turn = '01PUBLISHERENTRY';
  await page.addInitScript(turn => {
    const id = '01SEEDLOCAL';
    localStorage.setItem('yoke-mock-thread-' + id, JSON.stringify([
      { type: 'sent', id: turn, at: Date.now() - 120_000, text: 'Share this selected message.', to: id, label: 'AD' },
    ]));
  }, turn);
  await openAfterModeCheck(page, mock);
  // Kept on window: waitForFunction takes an async predicate's promise as true, and never waits.
  await page.evaluate(async () => { window.__app = (await import('/src/app.ts')).state; });
  await page.waitForFunction(() => window.__app.loaded);
  await page.evaluate(async () => {
    const { state, setView } = await import('/src/app.ts');
    setView('chat');
    const { loadPerson } = await import('/src/signin.ts');
    const { itemSharePublisher } = await import('/src/itemSharePublisher.ts');
    const { observeStop } = await import('/src/stopSignal.ts');
    await loadPerson();
    observeStop(false);
    const ids = state.projects.slice(0, 2).map(project => project.id);
    if (ids.length !== 2) throw new Error('Need two mock projects.');
    ids.forEach((project, i) => {
      const entry = document.createElement('button');
      entry.textContent = 'Open fixture item in project ' + (i + 1);
      entry.addEventListener('click', () => {
        state.selected = project;
        state.mode = { kind: 'view' };
        itemSharePublisher.open({
          project, kind: 'task', id: 'fixture-task', title: 'Selected task', text: '# Selected text',
        }, entry);
      });
      document.body.append(entry);
    });
  });

  const dialog = page.getByRole('dialog', { name: 'Share a secret link' });
  const button = name => dialog.getByRole('button', { name, exact: true });
  const link = dialog.getByRole('textbox', { name: 'Secret link', exact: true });
  const visibility = dialog.getByRole('combobox', { name: 'Visibility', exact: true });
  const status = dialog.getByRole('status');
  const open = async i => {
    await page.getByRole('button', { name: 'Open fixture item in project ' + i, exact: true }).click();
    await dialog.waitFor();
  };
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
  // Opening an item with no link makes one and copies it: the button reads Copied, with a green check.
  async function created() {
    await button('Copied').waitFor();
    const value = await link.inputValue();
    assert.match(value, /^https:\/\/yoke\.is\/s\/[a-f\d]{32}\/[a-f\d]{32}#k=[A-Za-z\d_-]{43}$/);
    assert.equal(await clipboard(), value, 'the new link is on the clipboard');
    assert.equal(await status.textContent(), '', 'no notice at the bottom');
    return value;
  }

  const selectedMessage = page.locator(`.msg.me[data-msg="${turn}"]`);
  await selectedMessage.hover();
  await page.evaluate(() => navigator.clipboard.writeText('before'));
  await selectedMessage.getByRole('button', { name: 'Secret link', exact: true }).click();
  await dialog.waitFor();
  const message = await created();
  if (out) await page.screenshot({ path: `${out}/secret-link-dialog-copied.png` });
  await button('Close').click();
  const copiedIcon = selectedMessage.getByRole('button', { name: 'Link copied', exact: true });
  await copiedIcon.waitFor();
  if (out) {
    // The sender's buttons sit on the bubble's top edge, with their tip above.
    const m = await selectedMessage.boundingBox();
    await page.screenshot({ path: `${out}/secret-link-button-copied.png`, clip: { x: m.x + m.width - 300, y: Math.max(0, m.y - 50), width: 300, height: m.height + 60 } });
  }
  await copiedIcon.waitFor({ state: 'detached', timeout: 5_000 });
  await selectedMessage.hover();
  await page.evaluate(() => navigator.clipboard.writeText('before'));
  await selectedMessage.getByRole('button', { name: 'Secret link', exact: true }).click();
  await dialog.waitFor();
  await button('Copied').waitFor();
  assert.equal(await link.inputValue(), message, 'the actual chat action reopens its saved message link');
  assert.equal(await clipboard(), message, 'reopening copies the saved link');
  await button('Close').click();

  await page.setViewportSize({ width: 390, height: 844 });
  await open(1);
  assert.equal(await dialog.getByRole('textbox', { name: 'Email address' }).count(), 0);
  const first = await created();
  assert.equal(await visibility.inputValue(), 'members', 'a new link is for project members');
  await visibility.selectOption('anyone');
  await status.getByText('Visibility updated.').waitFor();
  await button('Close').click();
  await open(1);
  assert.equal(await link.inputValue(), first);
  assert.equal(await visibility.inputValue(), 'anyone');
  await button('Close').click();

  await open(2);
  const second = await created();
  assert.notEqual(new URL(second).pathname.split('/')[2], new URL(first).pathname.split('/')[2]);
  await button('Close').click();

  await page.evaluate(async () => (await import('/src/stopSignal.ts')).observeStop(true));
  await open(1);
  assert.equal(await link.inputValue(), first);
  await button('Revoke link').click();
  const confirmation = page.getByRole('dialog', { name: 'Revoke this link?' });
  await confirmation.getByRole('button', { name: 'Revoke', exact: true }).click();
  await status.getByText('Link revoked.').waitFor();
  await button('Close').click();
  await open(1);
  await status.getByText('Stopped. Resume before creating a link.').waitFor();
  assert.equal(await link.isVisible(), false, 'no link is made while stopped');
  await button('Close').click();
  await open(2);
  assert.equal(await link.inputValue(), second);

  const guest = await context.newPage();
  guest.setDefaultTimeout(8_000);
  const guestURL = new URL(mock);
  guestURL.searchParams.set('mode', 'guest');
  await openAfterModeCheck(guest, guestURL);
  await guest.locator('#app .window main').waitFor();
  assert.equal(await guest.getByRole('button', { name: 'Secret link', exact: true }).count(), 0,
    'The guest window does not offer host publisher controls.');
  await guest.close();
  console.log('Item-share dialog keeps links by project and item, supports visibility and revoke, and refuses creation while stopped.');
} finally {
  await browser.close();
}
