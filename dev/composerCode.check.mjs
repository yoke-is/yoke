// python3 scripts/check-ui.py --base origin/main -- node dev/composerCode.check.mjs
// The chat box with code between backticks typed in it, in Chromium and in WebKit (the Mac app's
// engine): code shows in monospace on its background, a click and a selection land where they
// were made inside and after it, long code wraps inside the box, and Enter sends the words as typed.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright-core';
// On a Mac, End scrolls; Command+Down moves the caret to the end of the words.
const toEnd = process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End';
const out = process.env.COMPOSER_SHOTS ?? mkdtempSync(join(tmpdir(), 'composer-code-'));
const tag = process.env.SHOT_TAG ?? 'after';
mkdirSync(out, { recursive: true });

/** The page point at the middle of character `at` of the box's words. */
const charPoint = (box, at) => box.evaluate((el, at) => {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let left = at;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (left < n.data.length) {
      const r = document.createRange();
      r.setStart(n, left);
      r.setEnd(n, left + 1);
      const b = r.getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2, left: b.left, right: b.right };
    }
    left -= n.data.length;
  }
  throw new Error(`no character ${at}`);
}, at);

for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2 });
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor();
    const box = page.locator('.composer-wrap .vc-text').first();
    await box.waitFor();
    const shot = (what) => {
      const path = join(out, `composer-code-${what}-${name}-${tag}.png`);
      console.log({ tag, name, shot: path });
      return page.locator('.composer-wrap .vc-box').first().screenshot({ path, caret: 'initial' });
    };
    if (tag === 'before') {
      for (const [what, words] of [['short', 'Can you run `npm test -- composer` and tell me what fails?'], ['long', 'Paste this: `const result = await fetchEverythingFromTheServer({ project, includeArchived: true, pageSize: 500 })` then rerun']]) {
        await box.fill(words);
        await shot(what);
      }
      continue;
    }
    const sent = [];
    await page.exposeFunction('noteSend', (text) => sent.push(text));
    await page.evaluate(() => {
      const t = window.__TAURI_INTERNALS__;
      const invoke = t.invoke.bind(t);
      t.invoke = (cmd, args, ...rest) => (cmd === 'chat_send' && window.noteSend(args.text), invoke(cmd, args, ...rest));
    });
    const value = () => box.evaluate((el) => el.value);
    const caret = () => box.evaluate((el) => [el.selectionStart, el.selectionEnd]);

    // Typed key by key, as a person does: the span turns into code once its closing backtick is in.
    const typed = 'Can you run `npm test` and tell me what fails?';
    await box.click();
    await page.keyboard.type(typed);
    assert.equal(await value(), typed);
    assert.deepEqual(await caret(), [typed.length, typed.length], 'caret stays after the last key');
    const code = box.locator('.vc-code');
    assert.equal(await code.textContent(), '`npm test`');
    const look = await code.evaluate((c) => ({ font: getComputedStyle(c).fontFamily, bg: getComputedStyle(c).backgroundColor, text: getComputedStyle(c.closest('.vc-text')).fontFamily }));
    assert.match(look.font, /mono|Menlo|SF Mono/i, `code font ${look.font}`);
    assert.notEqual(look.bg, 'rgba(0, 0, 0, 0)', 'code has its background');
    assert.doesNotMatch(look.text, /mono/i, `the box's words stay in ${look.text}`);
    await shot('short');

    // A click on the "t" of "test" puts the caret before it, inside the code.
    const at = typed.indexOf('test');
    const t = await charPoint(box, at);
    await page.mouse.click(t.left + 1, t.y);
    assert.deepEqual(await caret(), [at, at], 'caret where the click inside the code was');
    await page.keyboard.type('x');
    assert.equal(await value(), typed.slice(0, at) + 'x' + typed.slice(at));
    assert.equal(await code.textContent(), '`npm xtest`', 'the key went in inside the code');
    await page.keyboard.press('Backspace');
    assert.equal(await value(), typed);
    await shot('caret-in-code');

    // A click just after the closing backtick puts the caret after the span, in plain words.
    const after = typed.indexOf('` and') + 1;
    const a = await charPoint(box, after);
    await page.mouse.click(a.left + 1, a.y);
    assert.deepEqual(await caret(), [after, after], 'caret after the span');
    await page.keyboard.type('!');
    assert.equal(await value(), typed.slice(0, after) + '!' + typed.slice(after));
    assert.equal(await code.textContent(), '`npm test`', 'a key after the span stays out of it');
    await page.keyboard.press('Backspace');

    // A drag from inside the code to past it selects those words, and copying gives them as typed.
    const from = typed.indexOf('test');
    const to = typed.indexOf('tell');
    const p = await charPoint(box, from);
    const q = await charPoint(box, to);
    await page.mouse.move(p.left + 1, p.y);
    await page.mouse.down();
    await page.mouse.move(q.left + 1, q.y, { steps: 6 });
    await page.mouse.up();
    assert.deepEqual(await caret(), [from, to], 'selection where the drag was');
    assert.equal(await page.evaluate(() => getSelection().toString()), typed.slice(from, to));
    await shot('selection');

    // Copy and paste carry the words as typed: the pasted span is code again where it lands.
    await page.keyboard.press('ControlOrMeta+c');
    await page.keyboard.press(toEnd);
    await page.keyboard.type(' ');
    await page.keyboard.press('ControlOrMeta+v');
    const pasted = typed + ' ' + typed.slice(from, to);
    assert.equal(await value(), pasted, 'pasted as copied');
    assert.deepEqual(await caret(), [pasted.length, pasted.length], 'caret after the paste');
    await page.keyboard.press('ControlOrMeta+z');
    await page.keyboard.press('ControlOrMeta+z');
    assert.equal(await value(), typed, 'Undo takes the paste and the space back');

    // Undo takes back the last edit, and the words are the box's own again.
    await page.keyboard.press(toEnd);
    await page.keyboard.type(' now');
    await page.keyboard.press('ControlOrMeta+z');
    assert.equal(await value(), typed, 'Undo takes the typing back');

    // An input method composes inside the code and commits its pick there (Chromium drives one).
    if (name === 'chromium') {
      const cdp = await page.context().newCDPSession(page);
      const inside = typed.indexOf('test');
      const c = await charPoint(box, inside);
      await page.mouse.click(c.left + 1, c.y);
      await cdp.send('Input.imeSetComposition', { text: 'に', selectionStart: 1, selectionEnd: 1 });
      await cdp.send('Input.imeSetComposition', { text: 'にほん', selectionStart: 3, selectionEnd: 3 });
      await cdp.send('Input.insertText', { text: '日本' });
      const composed = typed.slice(0, inside) + '日本' + typed.slice(inside);
      assert.equal(await value(), composed, 'the committed pick is in the words');
      assert.equal(await code.textContent(), '`npm 日本test`', 'and inside the code');
      assert.deepEqual(await caret(), [inside + 2, inside + 2], 'caret after the pick');
      await page.keyboard.press('ControlOrMeta+z');
      assert.equal(await value(), typed, 'Undo takes the pick back');
    }

    // Long code wraps inside the box instead of running past its edge.
    const long = 'Paste this: `const result = await fetchEverythingFromTheServer({ project, includeArchived: true, pageSize: 500 })` then rerun';
    await box.fill(long);
    assert.equal(await value(), long);
    const fit = await box.evaluate((el) => {
      const c = el.querySelector('.vc-code');
      const lines = new Set([...c.getClientRects()].map((r) => Math.round(r.top))).size;
      return { lines, scroll: el.scrollWidth, width: el.clientWidth, right: Math.max(...[...c.getClientRects()].map((r) => r.right)), edge: el.getBoundingClientRect().right };
    });
    assert.ok(fit.lines > 1, `long code wraps (${fit.lines} line)`);
    assert.ok(fit.scroll <= fit.width && fit.right <= fit.edge, `code stays inside the box: ${JSON.stringify(fit)}`);
    await shot('long');

    // A long draft grows the box to its cap, then scrolls; the layer for live words wraps alike.
    await box.fill('Trace:\n```\n' + Array.from({ length: 30 }, (_, i) => `frame ${i} at handleRequest (server/routes/projects/index.ts:${100 + i}:17)`).join('\n') + '\n```');
    await page.keyboard.press(toEnd);
    const tall = await box.evaluate((el) => ({ height: el.getBoundingClientRect().height, top: el.scrollTop, width: el.clientWidth, ghost: el.parentElement.querySelector('.vc-ghost').clientWidth }));
    assert.ok(tall.height <= 201 && tall.height >= 199, `box capped at 200px: ${tall.height}`);
    assert.ok(tall.top > 0, 'scrolled to the caret at the end');
    assert.equal(tall.width, tall.ghost, `box ${tall.width}px wide, layer ${tall.ghost}px`);
    await shot('tall');

    // Shift+Enter starts a line; Enter sends the words exactly as typed.
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('Try `npm ci`');
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.type('then `npm test`');
    const message = 'Try `npm ci`\nthen `npm test`';
    assert.equal(await value(), message);
    await shot('two-lines');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('.composer-wrap .vc-text')?.value === '');
    assert.deepEqual(sent, [message], 'sent as typed');
    console.log({ tag, name, sent });
  } finally { await browser.close(); }
}

