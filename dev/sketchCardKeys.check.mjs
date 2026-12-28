// python3 scripts/check-ui.py --timeout 240 -- node dev/sketchCardKeys.check.mjs OUT_DIR
// The actual drawing keeps text indentation; Share and board notices stay in front of it.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';
const out = process.argv[2];
assert.ok(out && process.env.YOKE_MOCK_URL);
mkdirSync(out, { recursive: true });
const failures = [];
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(20000);
    await page.goto(`${process.env.YOKE_MOCK_URL}?filed&calm&silent&update=none&signedin`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.view-toggle button[aria-label^="Build"]').click();
    await page.evaluate(async () => (await import('/src/board.ts')).openBead('yoke-7k2.7'));
    await page.locator('.drawer .task-canvas-toggle').click();
    const panel = page.locator('.canvas-panel');
    await panel.locator('.excalidraw').waitFor();
    await panel.locator('label:has([data-testid="toolbar-text"])').click();
    const box = await panel.locator('canvas').last().boundingBox();
    await page.mouse.click(box.x + 320, box.y + 220);
    const text = panel.locator('textarea.excalidraw-wysiwyg');
    await text.fill('Checkout');
    await text.press('Tab');
    const indented = await text.count() && await text.evaluate(el => el === document.activeElement && el.value !== 'Checkout');
    if (!indented) failures.push(`${engine.name()}: text Tab lost indentation or focus`);
    await page.screenshot({ path: `${out}/${engine.name()}-text-keys.png` });
    await panel.locator('label:has([data-testid="toolbar-selection"])').click();
    const swatch = panel.locator('.color-picker-container button').first();
    await swatch.focus();
    await swatch.evaluate(el => el.addEventListener('keydown', e => { window.sketchRowTabTrapped = e.defaultPrevented; }, { once: true }));
    await page.keyboard.press('Tab');
    assert.ok(await page.evaluate(() => window.sketchRowTabTrapped), 'permanent editor swatches stay in Sketch Tab order');
    assert.ok(await panel.evaluate(el => el.contains(document.activeElement)));
    await panel.locator('.color-picker__button.active-color').first().click();
    const picker = panel.locator('.color-picker-content');
    await picker.waitFor();
    await picker.locator('button').first().focus();
    await page.keyboard.press('Tab');
    assert.ok(await picker.evaluate(el => el.contains(document.activeElement)), 'editor color popup retains Tab navigation');
    await page.keyboard.press('Escape');
    // Fail only the follow-up card read: the drawing saves, but the Concierge can't be told.
    await page.evaluate(() => {
      window.sketchOriginalInvoke = window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke = (cmd, args, ...rest) => cmd === 'bead_show' && args.bead === 'yoke-7k2.7'
        ? Promise.reject({ kind: 'failed', message: 'synthetic read failure' }) : window.sketchOriginalInvoke(cmd, args, ...rest);
    });
    await panel.getByRole('button', { name: 'Add to task', exact: true }).click();
    const toast = page.locator('.board-toast', { hasText: "Added, but couldn't tell the Concierge." });
    await toast.waitFor();
    const hits = selector => page.evaluate(selector => { const el = document.querySelector(selector); if (!el) return false; const r = el.getBoundingClientRect(); const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return hit === el || el.contains(hit); }, selector);
    await toast.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    if (!await hits('.board-toast')) failures.push(`${engine.name()}: board notice is behind Sketch`);
    await page.screenshot({ path: `${out}/${engine.name()}-notice.png` });
    await page.evaluate(() => { window.__TAURI_INTERNALS__.invoke = window.sketchOriginalInvoke; });
    await panel.getByRole('button', { name: 'Share', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Share the Yoke project', exact: true });
    await dialog.waitFor();
    if (!await hits('.whats-new-scrim .dialog[aria-label="Share the Yoke project"]')) failures.push(`${engine.name()}: Share dialog is behind Sketch`);
    await page.screenshot({ path: `${out}/${engine.name()}-share.png` });
    await page.evaluate(async () => (await import('/src/components/dialogs.ts')).closeDialog());
    // The text remains selected, so the editor's inline formatting pickers are present.
    await panel.locator('.task-canvas-toggle').focus();
    await page.keyboard.press('Tab');
    assert.ok(await panel.evaluate(el => el.contains(document.activeElement)), 'header Tab stays in Sketch with a drawing selected');
    // Export owns Escape; once it closes, body-focus keys belong to the workspace.
    await panel.getByRole('button', { name: 'Export', exact: true }).click();
    await panel.locator('.export-menu button').first().focus();
    await page.keyboard.press('Escape');
    assert.equal(await panel.locator('.export-menu').isVisible(), false);
    await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
    await page.keyboard.press('Tab');
    assert.ok(await panel.evaluate(el => el.contains(document.activeElement)), 'body Tab enters Sketch with an editor picker present');
    await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
    await page.keyboard.press('Escape');
    try { await panel.waitFor({ state: 'detached', timeout: 15000 }); } catch { failures.push(`${engine.name()}: body Escape didn't close Sketch`); console.log('close state', await page.evaluate(() => ({focus:document.activeElement?.outerHTML.slice(0,200),modals:[...document.querySelectorAll('[aria-modal=true],dialog[open]')].map(el=>el.outerHTML.slice(0,220)),status:document.querySelector('.canvas-status')?.textContent}))); }
  } finally { await browser.close(); }
}
console.log('Sketch card interaction failures:', failures);
assert.deepEqual(failures, []);
