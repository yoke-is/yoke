// Headless check of the keyboard shortcuts: each ⌘ key does what the list says; F, C and B work alone;
// ⌘F opens Find from every screen but Settings; "f" typed in every text box on every screen is typed; one setting turns the letters and their hints off.
//   python3 scripts/check-ui.py --timeout 300 -- node dev/oneKey.check.mjs [OUT_DIR]
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? null;
const BOXES = 'input:not([type=checkbox], [type=radio], [type=range], [type=file], [type=color], [type=button], [type=submit]), textarea, [contenteditable]:not([contenteditable="false"])';
/** Drawn boxes the person can type in, each marked so it can be found again. */
const mark = (sel) => [...document.querySelectorAll(sel)].filter((el) => !el.disabled && !el.readOnly && el.checkVisibility({ visibilityProperty: true }) && el.getClientRects().length).map((el, i) => { el.dataset.box = i; return el.getAttribute('aria-label') || el.placeholder || el.name || el.className; });

async function run(engine) {
  const browser = await engine.launch({ headless: true });
  const name = engine.name();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(15_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&relay=up`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('nav.side').waitFor();
    const app = (f, arg) => page.evaluate(`import('/src/app.ts').then((app) => (${f})(app, ${JSON.stringify(arg ?? null)}))`);
    const at = () => app((a) => ({ mode: a.state.mode.kind, view: a.state.view, project: a.state.selected }));
    const go = (mode, view) => app((a, [mode, view]) => { a.setMode({ kind: mode }); if (view) a.setView(view); document.activeElement?.blur?.(); }, [mode, view]);
    const find = page.getByRole('combobox', { name: 'Search commands' });
    const sheet = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
    const until = async (what, ok) => { for (let i = 0; i < 60; i++) { if (await ok()) return; await page.waitForTimeout(50); } assert.fail(`${name}: ${what}: ${JSON.stringify(await at())}`); };
    const lands = async (keys, want) => { await page.keyboard.press(keys); await until(keys, async () => { const s = await at(); return Object.entries(want).every(([k, v]) => s[k] === v); }); };

    // Every ⌘ key, from the chat.
    await go('view', 'board');
    await lands('Meta+Shift+C', { view: 'chat' });
    await lands('Meta+Shift+B', { view: 'board' });
    await lands('Meta+Shift+M', { view: 'memory' });
    await lands('Meta+Shift+D', { view: 'deploy' });
    await lands('Meta+L', { view: 'chat' });
    await until('⌘L puts the keyboard in the message box', () => page.evaluate(() => !!document.activeElement?.matches('.vc-text')));
    await lands('Meta+,', { mode: 'settings' });
    await page.keyboard.press('Meta+f');
    await until('⌘F goes to Settings\u2019 search', () => page.evaluate(() => document.activeElement?.tagName === 'INPUT'));
    await page.evaluate(() => document.activeElement.blur());
    await lands('Escape', { mode: 'view' });
    await lands('Meta+n', { mode: 'add' });
    await go('view', 'chat');
    const ids = await app((a) => a.state.projects.map((p) => p.id));
    await page.keyboard.press('Meta+1');
    const first = (await at()).project;
    assert.ok(ids.includes(first));
    await page.keyboard.press('Meta+2');
    const second = (await at()).project;
    assert.notEqual(second, first, `${name}: ⌘2`);
    await lands('Meta+[', { project: first });
    await lands('Meta+]', { project: second });
    await lands('Meta+1', { project: first });
    for (const [keys, title] of [['Meta+Shift+A', /agent/i], ['Meta+Shift+I', /invite|people|share/i]]) {
      await go('view', 'chat');
      await page.keyboard.press(keys);
      const dialog = page.locator('[role=dialog][aria-modal="true"]').first();
      await dialog.waitFor();
      assert.match(await dialog.getAttribute('aria-label') ?? '', title, `${name}: ${keys}`);
      await dialog.locator('.close-x, [aria-label="Close"]').first().click();
      await dialog.waitFor({ state: 'detached' });
    }
    await page.keyboard.press('Meta+k');
    await find.waitFor();
    await page.keyboard.press('Meta+k');
    await find.waitFor({ state: 'detached' });

    // ⌘F opens Find from every screen but Settings, and leaves a text box alone.
    for (const [mode, view] of [['view', 'chat'], ['view', 'board'], ['view', 'library'], ['view', 'deploy'], ['inbox'], ['people'], ['add']]) {
      await go(mode, view);
      await page.keyboard.press('Meta+f');
      await find.waitFor();
      assert.equal(await find.inputValue(), '');
      if (out && view === 'board') await page.screenshot({ path: `${out}/cmd-f-${name}-board.png` });
      await page.keyboard.press('Escape');
      await find.waitFor({ state: 'detached' });
    }
    await go('view', 'chat');
    await page.locator('.composer-wrap .vc-text').first().focus();
    await page.keyboard.press('Meta+f');
    await page.waitForTimeout(200);
    assert.equal(await find.count(), 0, `${name}: ⌘F in the message box opens nothing`);

    // The letters alone.
    await go('view', 'board');
    await lands('c', { view: 'chat' });
    await page.evaluate(() => document.activeElement?.blur?.());
    await lands('b', { view: 'board' });
    await page.keyboard.press('f');
    await find.waitFor();
    assert.equal(await find.inputValue(), '', `${name}: the F that opens it isn't typed into it`);
    await page.keyboard.type('fcb');
    assert.equal(await find.inputValue(), 'fcb');
    await page.keyboard.press('Escape');
    await find.waitFor({ state: 'detached' });

    // "f" in every text box on every screen.
    const typed = [];
    for (const [mode, view] of [['view', 'chat'], ['view', 'board'], ['view', 'library'], ['view', 'memory'], ['view', 'deploy'], ['view', 'shipped'], ['inbox'], ['people'], ['add'], ['settings']]) {
      await go(mode, view);
      await page.waitForTimeout(400);
      // The Board's own boxes show once a task, or the form for a new one, is open.
      if (view === 'board') {
        await page.locator('.board .card[data-bead]').first().click();
        const add = page.locator('.board').getByRole('button', { name: /add (a )?task|new task/i }).first();
        if (await add.count()) await add.click();
        await page.waitForTimeout(400);
      }
      if (mode === 'settings') await page.evaluate(() => { for (const d of document.querySelectorAll('.settings details')) d.open = true; });
      const names = await page.evaluate(`(${mark})(${JSON.stringify(BOXES)})`);
      for (let i = 0; i < names.length; i++) {
        // The caret goes to the end, as a click leaves it: WebKit selects every word when a script gives focus, and f would replace them.
        const got = await page.evaluate((i) => { const el = document.querySelector(`[data-box="${i}"]`); if (!el) return null; el.focus(); if (el.selectionStart != null) el.setSelectionRange(el.value.length, el.value.length); return document.activeElement === el ? el.value ?? el.textContent : null; }, i);
        if (got === null) continue;
        await page.keyboard.press('f');
        const now = await page.evaluate(() => { const el = document.activeElement; return { text: el.value ?? el.textContent, number: el.type === 'number' }; });
        assert.equal(await find.count(), 0, `${name}: f in ${names[i]} on ${view ?? mode} opened Find`);
        if (!now.number) assert.equal(now.text.length, got.length + 1, `${name}: f in ${names[i]} on ${view ?? mode} is typed`);
        await page.keyboard.press('Backspace');
        typed.push(`${view ?? mode}: ${names[i]}`);
      }
    }
    console.log(`${name}: typed f in ${typed.length} text boxes\n  ${typed.join('\n  ')}`);
    for (const screen of ['chat', 'board', 'library', 'inbox', 'settings']) assert.ok(typed.some((t) => t.startsWith(`${screen}:`)), `${name}: no text box was tried on ${screen}`);

    // The list, the hints and the setting.
    await go('view', 'chat');
    const build = page.locator('.view-toggle').getByRole('button', { name: 'Build' });
    assert.equal(await build.getAttribute('data-shortcut'), 'B or ⌘⇧B');
    assert.equal(await page.getByRole('button', { name: 'Search', exact: true }).first().getAttribute('title'), 'Search (F or ⌘K)');
    if (out) { await build.hover(); await page.screenshot({ path: `${out}/one-key-${name}-hint.png`, clip: { x: 0, y: 0, width: 1280, height: 160 } }); }
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.keyboard.press('Meta+/');
    await sheet.waitFor();
    const keys = (label) => sheet.locator('dt', { hasText: new RegExp(`^${label}$`) }).locator('xpath=following-sibling::dd[1]').locator('kbd').allTextContents();
    assert.deepEqual([await keys('Find'), await keys('Chat'), await keys('Board')], [['F', '⌘K'], ['C', '⌘⇧C'], ['B', '⌘⇧B']]);
    if (out) await sheet.screenshot({ path: `${out}/one-key-${name}-sheet.png` });
    await sheet.getByRole('checkbox').click();
    assert.deepEqual(await keys('Find'), ['⌘K'], `${name}: the list drops the letters`);
    await page.keyboard.press('Escape');
    await sheet.waitFor({ state: 'detached' });
    assert.equal(await build.getAttribute('data-shortcut'), '⌘⇧B');
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.keyboard.press('f');
    await page.waitForTimeout(200);
    assert.equal(await find.count(), 0, `${name}: F does nothing once turned off`);
    await go('settings');
    const box = page.locator('.settings').getByRole('checkbox', { name: /One-key/ });
    await box.scrollIntoViewIfNeeded();
    assert.equal(await box.isChecked(), false, `${name}: Settings shows the same choice`);
    if (out) await page.screenshot({ path: `${out}/one-key-${name}-settings.png` });
    await box.click();
    await go('view', 'chat');
    await page.keyboard.press('f');
    await find.waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

await Promise.all([run(chromium), run(webkit)]);
console.log('one-key check passed');
