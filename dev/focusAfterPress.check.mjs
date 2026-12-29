// Headless check: a button its own press disables has keyboard focus again once it can be pressed,
// here Refresh in the Ship tab, unless the person went somewhere else meanwhile.
//   python3 scripts/check-ui.py [--base origin/main] -- node dev/focusAfterPress.check.mjs [chromium|webkit]
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

const browser = await (process.argv[2] === 'webkit' ? webkit : chromium).launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  page.setDefaultTimeout(15_000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  // The tab's read waits until the check lets it go.
  const [here, there] = await page.evaluate(async () => {
    const ipc = window.__TAURI_INTERNALS__;
    const invoke = ipc.invoke;
    window.held = null;
    ipc.invoke = async (cmd, ...rest) => {
      if (cmd === 'deploy_inspect' && window.held) await window.held.wait;
      return invoke(cmd, ...rest);
    };
    window.hold = () => { let go; const wait = new Promise((r) => (go = r)); window.held = { wait, go }; };
    window.letGo = () => { window.held.go(); window.held = null; };
    const { state } = await import('/src/app.ts');
    return [state.selected, state.projects.find((p) => p.id !== state.selected).id];
  });
  const show = (id) => page.evaluate(async (id) => {
    const app = await import('/src/app.ts');
    app.state.selected = id;
    localStorage.setItem('yoke.ship', 'deploys');
    app.state.view = 'deploy';
    app.render();
  }, id);
  const refresh = page.locator('.deploy-refresh');
  const ready = () => page.locator('.deploy-refresh:enabled', { hasText: 'Refresh' }).waitFor();
  const at = () => page.evaluate(() => (document.activeElement === document.body ? 'page' : document.activeElement.dataset.focusKey));
  const press = async () => {
    await page.evaluate(() => window.hold());
    await refresh.focus();
    await page.keyboard.press('Enter');
    await page.locator('.deploy-refresh:disabled', { hasText: 'Inspecting…' }).waitFor();
    assert.equal(await at(), 'page', 'a disabled Refresh has no focus');
  };
  const letGo = () => page.evaluate(() => window.letGo());

  await show(there);
  await ready();
  await show(here);
  await ready();

  await press();
  await letGo();
  await ready();
  assert.equal(await at(), 'deploy-refresh', 'Refresh has focus again after its read');

  // Tab moves on while the read runs: focus stays where it went.
  await press();
  await page.locator('[data-focus-key="deploy-add-product"]').focus();
  await letGo();
  await ready();
  assert.equal(await at(), 'deploy-add-product', 'focus the person moved stays there');

  // A dialog opened over the tab during the read, which takes focus itself, and closed either
  // once the read ends or before.
  const dialog = page.locator('.dialog');
  const close = async () => {
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
  };
  for (const first of ['read', 'dialog']) {
    await press();
    await page.evaluate(async () => (await import('/src/components/dialogs.ts')).openDialog('invite', (await import('/src/app.ts')).state.selected));
    await dialog.waitFor();
    const inDialog = () => dialog.evaluate((el) => el === document.activeElement);
    assert.equal(await inDialog(), true, 'the dialog has focus');
    if (first === 'dialog') {
      await close();
      assert.equal(await refresh.isDisabled(), true, 'the read is still running');
    }
    await letGo();
    await ready();
    if (first === 'read') {
      assert.equal(await inDialog(), true, "Refresh doesn't take focus from the dialog");
      await close();
    } else assert.equal(await at(), 'page', "Refresh doesn't take focus once the dialog has closed");
  }

  // Another project, whose Refresh carries the same key and can be pressed.
  await press();
  await show(there);
  await ready();
  assert.equal(await at(), 'page', "another project's Refresh doesn't take focus");
  await letGo();
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
