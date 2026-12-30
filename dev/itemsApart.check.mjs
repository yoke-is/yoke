// Run with: python3 scripts/check-ui.py -- node dev/itemsApart.check.mjs [OUT_DIR for screenshots]
// A project first shared on the test server keeps its links in a room only its owner is in: the
// Secret link dialog says "Only you" for members-only links there, and "Project members" elsewhere.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Start this check with scripts/check-ui.py.');
const out = process.argv[2];
const browser = await chromium.launch({ headless: true });
try {
  for (const apart of [true, false]) {
    const mock = new URL(process.env.YOKE_MOCK_URL);
    mock.search = new URLSearchParams({ signedin: '1', silent: '1', relay: 'up', update: 'none' });
    if (apart) mock.searchParams.set('itemsapart', '1');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: mock.origin });
    await context.route('**/*', route =>
      new URL(route.request().url()).origin === mock.origin ? route.continue() : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    await page.goto(mock.href);
    await page.locator('html[data-mock-ready]').waitFor();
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
      const project = state.projects[0].id;
      const entry = document.createElement('button');
      entry.textContent = 'Open fixture item';
      entry.addEventListener('click', () => {
        state.selected = project;
        state.mode = { kind: 'view' };
        itemSharePublisher.open({ project, kind: 'task', id: 'fixture-task', title: 'Selected task', text: '' }, entry);
      });
      document.body.append(entry);
    });
    await page.getByRole('button', { name: 'Open fixture item', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Share a secret link' });
    await dialog.getByRole('button', { name: 'Copied', exact: true }).waitFor();
    const visibility = dialog.getByRole('combobox', { name: 'Visibility', exact: true });
    assert.equal(await visibility.inputValue(), 'members');
    const label = await visibility.locator('option[value="members"]').textContent();
    const text = await dialog.textContent();
    if (apart) {
      assert.equal(label, 'Only you');
      assert.match(text, /Only you can open this item\. This project's members joined it on another server/);
      assert.doesNotMatch(text, /Only signed-in project members/);
    } else {
      assert.equal(label, 'Project members');
      assert.match(text, /Only signed-in project members can open this item\./);
    }
    if (out) await dialog.screenshot({ path: `${out}/secret-link-${apart ? 'apart' : 'shared'}.png` });
    await context.close();
  }
  console.log('itemsApart check: passed');
} finally {
  await browser.close();
}
