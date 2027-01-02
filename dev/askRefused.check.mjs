// Headless check of "Ask about this" beside selected words: over a message only the host sees it is
// drawn dimmed, says why on a line inside the window, and a press opens nothing; over an ordinary
// message it is drawn as pressable and says nothing more. In Chromium and WebKit.
//   python3 scripts/check-ui.py -- node dev/askRefused.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
await mkdir(out, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';
for (const engine of [chromium, webkit]) {
  const name = engine.name();
  const browser = await engine.launch();
  try {
    for (const width of [1280, 760]) {
      const context = await browser.newContext({ viewport: { width, height: 800 }, deviceScaleFactor: 2 });
      await context.addInitScript(() => {
        const at = Date.now() - 600_000;
        const sent = (id, n, text) => ({ type: 'sent', id, at: at + n * 60_000, to: '01SEEDLOCAL', label: 'Concierge', author: { name: 'You', role: 'host' }, text });
        localStorage.setItem('yoke-mock-thread-01SEEDLOCAL', JSON.stringify([
          sent('01MSGOPEN', 0, 'Please start the review at noon today.'),
          sent('01MSGIMSG', 1, '<!-- yoke:imessage {"chat":"cht_1","message":"msg_1"} Private. -->\nRunning late, start the review without me.'),
        ]));
      });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${process.env.YOKE_MOCK_URL}?calm`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      const button = page.locator('.yk-copy-ask');
      const pick = async (id, words) => {
        // In a narrow window the channels run above the messages and can cover this one.
        await page.locator(`.msg[data-msg="${id}"]`).first().evaluate((msg) => msg.scrollIntoView({ block: 'center' }));
        await page.waitForTimeout(500);
        const line = await page.evaluate(([msg, said]) => {
          const walk = document.createTreeWalker(document.querySelector(`.msg[data-msg="${msg}"]`), NodeFilter.SHOW_TEXT);
          while (walk.nextNode()) {
            const from = walk.currentNode.data.indexOf(said);
            if (from < 0) continue;
            const r = document.createRange();
            r.setStart(walk.currentNode, from);
            r.setEnd(walk.currentNode, from + said.length);
            const b = r.getClientRects()[0];
            return { left: b.left, right: b.right, y: b.top + b.height / 2 };
          }
          return null;
        }, [id, words]);
        assert.ok(line, `${id} shows its words`);
        await page.mouse.move(line.left + 1, line.y);
        await page.mouse.down();
        await page.mouse.move(line.right - 1, line.y, { steps: 8 });
        await page.mouse.up();
        await button.waitFor({ timeout: 5000 });
        await page.screenshot({ path: `${out}/${name}-${width}-${id === '01MSGIMSG' ? 'refused' : 'open'}-${tag}.png` });
        return button.evaluate((el) => {
          const css = getComputedStyle(el);
          const why = document.getElementById(el.getAttribute('aria-describedby') ?? '');
          const box = el.closest('.yk-copy').getBoundingClientRect();
          return {
            disabled: el.disabled, opacity: css.opacity, cursor: css.cursor,
            why: why && why.getClientRects().length ? why.textContent : null,
            inside: box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight,
            held: !why || why.scrollWidth <= why.clientWidth,
          };
        });
      };
      const at = `${name} at ${width}px`;
      const refused = await pick('01MSGIMSG', 'start the review');
      assert.deepEqual(refused, {
        disabled: true, opacity: '0.55', cursor: 'default',
        why: "Only you see some of this, so it can't go in a message", inside: true, held: true,
      }, `${at}: refused`);
      const b = await button.boundingBox();
      await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
      assert.equal(await page.locator('.yk-pop').count(), 0, `${at}: a press on it opens nothing`);
      await page.mouse.click(2, 400);
      await button.waitFor({ state: 'detached', timeout: 5000 });
      const open = await pick('01MSGOPEN', 'start the review');
      assert.deepEqual([open.disabled, open.opacity, open.why, open.inside], [false, '1', null, true], `${at}: ordinary words`);
      await button.click();
      await page.locator('.yk-pop').waitFor({ timeout: 5000 });
      assert.deepEqual(errors, []);
      console.log(`ok: ${at}`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
}
