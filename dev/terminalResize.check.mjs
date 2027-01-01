// Headless check that the terminal drawer resizes by dragging its bar or top edge and with the
// arrow keys, at a normal window and at the smallest one the app allows, and that however far it
// is dragged the message box and 64px of the thread stay on screen. In small windows so do they with
// a draft too long to show whole, typing and with Speak on, and with a picture attached: the line being
// typed stays in view, and with the mic refused the picture's Remove still shows whole.
//   python3 scripts/check-ui.py --timeout 300 -- node dev/terminalResize.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { PNG } from './threadFixture.mjs';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const failures = [];
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    for (const [width, height] of [[1280, 800], [760, 520]]) {
      const at = `${engine.name()} ${width}x${height}`;
      const page = await browser.newPage({ viewport: { width, height } });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.addInitScript(() => localStorage.setItem('yoke.voice.autoSend', 'false'));
      try {
        const open = async (voice) => {
          await page.goto(`${process.env.YOKE_MOCK_URL}?voice=${voice}`);
          await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
          await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
          await page.locator('.composer-wrap button[aria-label="Terminal"]').click();
          await page.waitForFunction(() => window.mockTerminal?.opened.length === 1);
        };
        await open('1');
        const box = (s) => page.locator(s).first().boundingBox();
        const drag = async (part, dy) => {
          const b = await box(part);
          const [x, y] = [b.x + b.width / 2, b.y + b.height / 2];
          await page.mouse.move(x, y);
          await page.mouse.down();
          await page.mouse.move(x, y + dy, { steps: 8 });
          await page.mouse.up();
          return Math.round((await box('.term-drawer')).height);
        };
        const reachable = async (when) => {
          const [drawer, composer, thread] = [await box('.term-drawer'), await box('.composer-wrap'), await box('.thread')];
          const seen = JSON.stringify({ drawer, composer, thread });
          assert.ok(Math.abs(drawer.y + drawer.height - page.viewportSize().height) <= 1, `${when}: the drawer ends at the window's edge: ${seen}`);
          assert.ok(composer.y + composer.height <= drawer.y + 1, `${when}: the message box is above the drawer: ${seen}`);
          assert.ok(thread.height >= 63 && thread.y + thread.height <= composer.y + 1, `${when}: 64px of the thread show above the message box: ${seen}`);
          const send = page.locator('.composer-wrap button', { hasText: /^Send$/ }).last();
          assert.ok(await send.evaluate((el) => {
            const r = el.getBoundingClientRect();
            return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
          }), `${when}: Send can be pressed`);
        };

        await reachable('as opened');
        // Opened where the chat holds it below its usual height, a step still counts from what is on screen.
        const opened = Math.round((await box('.term-drawer')).height);
        await page.waitForFunction((h) => document.querySelector('.term-grip').getAttribute('aria-valuenow') === String(h), opened, { timeout: 5000 });
        await page.locator('.term-grip').focus();
        await page.keyboard.press('ArrowDown');
        assert.equal(Math.round((await box('.term-drawer')).height), opened - 24, 'the first down arrow makes it 24px shorter');
        const low = await drag('.term-spacer', 600);
        assert.equal(low, 120, 'dragged all the way down it keeps 120px');
        assert.equal(await drag('.term-spacer', -40), 160, 'the bar drags it up by as much as the pointer moved');
        assert.equal(await drag('.term-grip', 20), 140, 'its top edge drags it too');
        const before = await page.evaluate(() => window.mockTerminal.resized.length);
        const high = await drag('.term-spacer', -2000);
        assert.ok(high > 140, `it grows: ${high}`);
        await reachable('dragged all the way up');
        await page.waitForFunction((n) => window.mockTerminal.resized.length > n, before);
        await page.screenshot({ path: `${out}/terminal-tall-${engine.name()}-${width}-${tag}.png` });
        // A drag down from the top answers at once, not after taking back the pull past the limit.
        assert.equal(await drag('.term-spacer', 10), high - 10, 'it comes down from its tallest straight away');

        // Dragged past its limit, it keeps the height it was let go at when the window grows.
        await drag('.term-spacer', -2000);
        await page.setViewportSize({ width, height: height + 200 });
        await page.locator('.term-tab-name').first().click();
        assert.equal(Math.round((await box('.term-drawer')).height), high, 'a bigger window leaves its height alone');
        await page.setViewportSize({ width, height });
        await drag('.term-spacer', 10);

        const grip = page.locator('.term-grip');
        await grip.focus();
        await page.keyboard.press('ArrowDown');
        assert.equal(Math.round((await box('.term-drawer')).height), high - 34, 'the down arrow makes it 24px shorter');
        assert.equal(await grip.getAttribute('aria-valuenow'), String(high - 34));
        for (let i = 0; i < 40; i++) await page.keyboard.press('ArrowUp');
        assert.equal(Math.round((await box('.term-drawer')).height), high, 'the up arrow stops where the drag did');
        assert.equal(await grip.getAttribute('aria-valuenow'), String(high));
        await reachable('grown with the arrow keys');

        // A longer draft takes room from the drawer.
        const draft = page.locator('.composer-wrap').locator('textarea:visible, [contenteditable="true"]:visible, [contenteditable="plaintext-only"]:visible').first();
        await draft.click();
        for (let i = 0; i < 3; i++) await page.keyboard.press('Shift+Enter');
        const squeezed = Math.round((await box('.term-drawer')).height);
        assert.ok(squeezed < high, `the draft takes room from the drawer: ${squeezed}`);
        await reachable('beside a longer draft');
        // So does a shorter window. The grip says its new height at once, not at the next poll's redraw seconds later.
        await page.setViewportSize({ width, height: height - 20 });
        const shorter = Math.round((await box('.term-drawer')).height);
        assert.ok(shorter < squeezed, `the window takes room from the drawer: ${shorter}`);
        await page.waitForFunction((h) => document.querySelector('.term-grip').getAttribute('aria-valuenow') === String(h), shorter, { timeout: 1000 });
        await page.setViewportSize({ width, height });

        await page.locator('.term-new').click();
        await page.waitForFunction(() => window.mockTerminal.opened.length === 2);
        assert.equal(await page.locator('.term-tab').count(), 2, 'the bar\'s buttons still work');

        const long = Array.from({ length: 16 }, (_, i) => `line ${i + 1}`).join('\n');
        for (const mode of width === 760 ? ['send', 'speak'] : []) {
          await page.locator(`.composer-wrap [data-mode="${mode}"]`).click();
          await page.locator('.composer-wrap .vc-listen').waitFor({ state: mode === 'speak' ? 'visible' : 'hidden' });
          await draft.fill(long);
          for (const h of [560, 520]) {
            await page.setViewportSize({ width, height: h });
            assert.ok(await draft.evaluate((el) => el.scrollHeight > el.clientHeight), 'the long draft scrolls');
            await reachable(`${mode}, a long draft at ${h}px`);
            await page.screenshot({ path: `${out}/terminal-draft-${mode}-${engine.name()}-${h}-${tag}.png` });
          }
        }
        if (width === 760) {
          const paste = () => draft.evaluate((el, png) => {
            const files = new DataTransfer();
            files.items.add(new File([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], 'shot.png', { type: 'image/png' }));
            el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: files, bubbles: true, cancelable: true }));
          }, PNG);
          const picture = page.locator('.composer-wrap .attach-image');
          // Drawn at its new size, then where the caret's line is.
          const lineShows = async () => {
            await page.waitForTimeout(300);
            return draft.evaluate((el) => {
              const [line, view] = [getSelection().getRangeAt(0).getClientRects()[0], el.getBoundingClientRect()];
              return line.top >= view.top && line.bottom <= view.bottom;
            });
          };
          // Not in Speak: words being heard take the draft to its end.
          await page.locator('.composer-wrap [data-mode="send"]').click();
          await page.setViewportSize({ width, height: 640 });
          await draft.press('End');
          await page.keyboard.type('!');
          assert.ok(await lineShows(), 'the line being typed shows');
          await page.setViewportSize({ width, height: 580 });
          assert.ok(await lineShows(), 'it still shows in a shorter window');
          // Counted, 21px a line: just after a line break the engines give the caret no place, or the line above's.
          const newLineShows = async () => {
            await page.waitForTimeout(300);
            return draft.evaluate((el) => {
              const top = 12 + 21 * (el.value.slice(0, el.selectionEnd).split('\n').length - 1) - el.scrollTop;
              return top >= 0 && top + 21 <= el.clientHeight + 1;
            });
          };
          for (const [where, at] of [['middle', 55], ['end', long.length + 4]]) {
            await draft.evaluate((el, n) => { el.setSelectionRange(n, n); el.scrollTop = 0; }, at);
            for (const press of [1, 2, 3]) {
              await draft.press('Shift+Enter');
              assert.ok(await newLineShows(), `the new line shows after Shift+Return ${press} at the ${where}`);
            }
          }
          await draft.evaluate((el) => { el.scrollTop = 0; el.dispatchEvent(new InputEvent('beforeinput', { inputType: 'historyUndo', cancelable: true })); });
          assert.ok(await newLineShows(), 'Undo shows the new line it goes back to');
          await page.keyboard.type('!');
          await paste();
          await picture.waitFor();
          assert.ok(await lineShows(), 'it still shows under a pasted picture');
          await draft.evaluate((el) => (el.scrollTop = 0));
          await page.setViewportSize({ width, height: 520 });
          assert.ok(!await lineShows() && await draft.evaluate((el) => el.scrollTop === 0), 'a draft scrolled back up stays there');
          await page.locator('.composer-wrap [data-mode="speak"]').click();
          await reachable('speak, a long draft and a picture');

          await open('denied');
          await draft.fill(long);
          await page.locator('.composer-wrap [data-mode="speak"]').click();
          await page.locator('.composer-wrap .vc-banner', { hasText: 'Open System Settings' }).waitFor();
          await paste();
          // Found, scrolled to and measured in one step: a redraw can replace it in between.
          await page.waitForFunction(() => {
            const el = document.querySelector('.composer-wrap .attach-image .attach-x');
            if (!el) return false;
            el.scrollIntoView({ block: 'nearest' });
            const [b, slot] = [el.getBoundingClientRect(), el.closest('.above-slot').getBoundingClientRect()];
            return b.height > 0 && b.top >= slot.top - 1 && b.bottom <= slot.bottom + 1;
          }, null, { timeout: 5000 }).catch(() => assert.fail('with the mic refused, all of Remove shows'));
          await reachable('the mic refused, a long draft and a picture');
          await page.screenshot({ path: `${out}/terminal-refused-${engine.name()}-${tag}.png` });
          await picture.locator('.attach-x').click();
        }
        assert.deepEqual(errors, []);
        console.log(`ok ${at}: up to ${high}px`);
      } catch (e) {
        failures.push(at);
        console.log(`FAIL ${at}: ${e.message}`);
        await page.screenshot({ path: `${out}/terminal-fail-${engine.name()}-${width}-${tag}.png` });
      }
      await page.close();
    }
  } finally {
    await browser.close();
  }
}
assert.deepEqual(failures, []);
