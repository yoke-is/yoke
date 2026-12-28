// Headless check that a redraw while the mouse is down selecting thread text keeps the selection,
// in Chromium and WebKit: press on a message's text, drag part way, redraw, drag on, release.
//   python3 scripts/check-ui.py -- node dev/selectRedraw.check.mjs [OUT_DIR]
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
await mkdir(out, { recursive: true });
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&code`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.thread .msg[data-msg]').first().waitFor();
    // The first line of the first message text long enough to drag across.
    const line = await page.evaluate(() => {
      const walk = document.createTreeWalker(document.querySelector('.thread'), NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        if ((n.textContent ?? '').trim().length < 30 || !n.parentElement?.closest('.msg[data-msg]') || n.parentElement.closest('button, a, .who')) continue;
        const r = document.createRange();
        r.selectNodeContents(n);
        const box = r.getClientRects()[0];
        if (box && box.width > 200) return { x: box.left + 4, y: box.top + box.height / 2, right: box.left + Math.min(box.width - 4, 260), text: n.textContent };
      }
      return null;
    });
    assert.ok(line, 'no message text to select');
    await page.mouse.move(line.x, line.y);
    await page.mouse.down();
    await page.mouse.move(line.x + 60, line.y, { steps: 4 });
    // The same module the app runs, so this is the app's own redraw.
    await page.evaluate(async () => (await import('/src/app.ts')).render());
    await page.mouse.move(line.right, line.y, { steps: 4 });
    await page.mouse.up();
    await page.waitForTimeout(100);
    const picked = await page.evaluate(() => {
      const s = window.getSelection();
      const node = s && s.rangeCount ? s.getRangeAt(0).commonAncestorContainer : null;
      const el = node instanceof Element ? node : node?.parentElement;
      return { text: s?.toString() ?? '', inThread: Boolean(el?.closest('.thread')) };
    });
    await page.screenshot({ path: `${out}/${process.env.SHOT_TAG ?? 'after'}-${engine.name()}.png` });
    assert.ok(picked.text.trim().length > 5, `${engine.name()}: the selection was lost (${JSON.stringify(picked.text)})`);
    assert.ok(picked.inThread, `${engine.name()}: the selection left the thread`);
    assert.ok(line.text.includes(picked.text.trim().slice(0, 10)), `${engine.name()}: selected ${JSON.stringify(picked.text)}, not the dragged line`);
    await page.locator('.yk-copy').waitFor({ timeout: 2000 });
    console.log(`${engine.name()}: the selection survived a redraw mid-drag, with its Copy popover`);
  } finally {
    await browser.close();
  }
}
