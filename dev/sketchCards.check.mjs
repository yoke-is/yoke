// python3 scripts/check-ui.py --base BASE_SHA --timeout 360 -- node dev/sketchCards.check.mjs OUT_DIR
// Made-up cards and drawings: task/epic Sketch fills the window, closes back to its card,
// and the chat's past-sketches shortcut opens only Sketch items in the Library.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';
const out = process.argv[2];
assert.ok(out && process.env.YOKE_MOCK_URL);
mkdirSync(out, { recursive: true });
const before = process.env.SHOT_TAG === 'before';
const tag = before ? 'before' : 'after';
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch({ headless: true });
  try {
    for (const width of [1280, 620]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      page.setDefaultTimeout(25000);
      const shot = async name => {
        const file = `${out}/${engine.name()}-${width}-${name}-${tag}.png`;
        await page.screenshot({ path: file });
      };
      await page.goto(`${process.env.YOKE_MOCK_URL}?filed&calm&silent&update=none&library=demo`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      await page.locator('.view-toggle button[aria-label^="Build"]').click();
      for (const [id, title] of [['yoke-7k2.7', 'Mock data for the board'], ['yoke-7k2', 'Voice composer']]) {
        await page.evaluate(async id => (await import('/src/board.ts')).openBead(id), id);
        const drawer = page.locator('.drawer');
        await drawer.locator('.task-canvas-toggle').waitFor();
        if (!before) assert.equal(await drawer.locator('.task-canvas-toggle').innerText(), 'Sketch');
        await drawer.locator('.task-canvas-toggle').click();
        const panel = page.locator('.canvas-panel');
        await panel.locator('.excalidraw').waitFor();
        await shot(id === 'yoke-7k2' ? 'epic' : 'task');
        if (!before && id === 'yoke-7k2') {
          await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
          await shot('epic-dark');
          await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
        }
        if (!before) {
          const box = await panel.boundingBox();
          assert.deepEqual(box, { x: 0, y: 0, width, height: 900 });
          assert.equal(await panel.getAttribute('aria-modal'), 'true');
          const hit = await panel.evaluate(el => document.elementFromPoint(3, 3) === el);
          assert.ok(hit, 'the frame catches a click instead of the app behind it');
          assert.equal(await panel.locator('.task-title').textContent(), title);
          assert.match(await panel.ariaSnapshot(), /dialog "Sketch for/);
          await panel.locator('button').last().focus();
          await page.keyboard.press('Tab');
          assert.ok(await panel.evaluate(el => el.contains(document.activeElement)), 'Tab stays inside Sketch');
        }
        if (before) await panel.locator('.task-canvas-toggle').click();
        else if (id === 'yoke-7k2') { await panel.locator('.task-canvas-toggle').focus(); await page.keyboard.press('Escape'); }
        else await panel.locator('button.close').click();
        await panel.waitFor({ state: 'detached' });
        assert.equal(await drawer.getAttribute('data-card'), id);
        if (!before) {
          assert.ok(await drawer.isVisible(), 'closing Sketch leaves its originating card visible');
          assert.ok(await drawer.locator('.task-canvas-toggle').evaluate(el => el === document.activeElement), 'focus returns to the card Sketch control');
          await shot(id === 'yoke-7k2' ? 'epic-return' : 'task-return');
        }
        await drawer.locator('button.close').click();
      }
      // The same task opened over chat has a different containing panel from the Board.
      await page.evaluate(async () => {
        const { setView, state } = await import('/src/app.ts');
        setView('chat');
        (await import('/src/components/chatTaskPanel.ts')).openChatTask(state.selected, 'yoke-7k2.7', null);
      });
      await page.locator('.task-panel .drawer .task-canvas-toggle').click();
      const overChat = page.locator('.task-panel .canvas-panel');
      await overChat.locator('.excalidraw').waitFor();
      await shot('task-from-chat');
      if (!before) {
        assert.deepEqual(await overChat.boundingBox(), { x: 0, y: 0, width, height: 900 });
        assert.ok(await overChat.evaluate(el => document.elementFromPoint(3, 3) === el));
      }
      if (before) await overChat.locator('.task-canvas-toggle').click();
      else await overChat.locator('button.close').click();
      await overChat.waitFor({ state: 'detached' });
      if (!before) {
        assert.ok(await page.locator('.task-panel .drawer').isVisible());
        assert.ok(await page.locator('.task-panel .drawer .task-canvas-toggle').evaluate(el => el === document.activeElement));
        await shot('task-from-chat-return');
      }
      await page.locator('.task-panel .drawer button.close').click();
      await page.evaluate(async () => {
        const { setView, state } = await import('/src/app.ts');
        setView('chat');
        const c = document.createElement('canvas'); c.width = c.height = 80;
        const g = c.getContext('2d'); g.fillStyle = '#ffb200'; g.fillRect(10,10,60,60);
        await window.__TAURI_INTERNALS__.invoke('library_add_sketch', { id: state.selected, title: 'Checkout layout', png: c.toDataURL('image/png').split(',')[1] });
      });
      await page.getByRole('button', { name: 'Draw on a canvas', exact: true }).click();
      const sketch = page.locator('.inline-sketch');
      await sketch.locator('.excalidraw').waitFor();
      await shot('chat');
      if (!before) {
        await sketch.getByLabel('Sketch note', { exact: true }).fill('Try a wider checkout');
        await sketch.getByRole('button', { name: 'View all past sketches', exact: true }).click();
        await page.locator('.lib-name', { hasText: 'Checkout layout' }).waitFor();
        assert.deepEqual(await page.locator('.lib-name').allTextContents(), ['Checkout layout']);
        await shot('past-sketches');
      }
      await page.close();
    }
  } finally { await browser.close(); }
}
console.log(before ? "before: Captured task, epic and chat screenshots in Chromium and WebKit at 1280 and 620px; assertions are skipped on the base." : "after: Sketch task/epic geometry, wording, return destination and Library shortcut checked in Chromium and WebKit at 1280 and 620px.");
