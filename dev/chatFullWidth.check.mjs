// Headless check that the words of a message fill the chat's width: paragraphs, lists, quotes and
// code run to the right edge of the space their message has, in the channel and in an open thread,
// in a wide and a narrow window, and nothing makes the chat scroll sideways. All fixture data.
// SHOT_TAG=before only takes the pictures.
//   python3 scripts/check-ui.py -- node dev/chatFullWidth.check.mjs [OUT_DIR]
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const ID = '01SEEDLOCAL';
const out = process.argv[2] ?? null;
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';

const LONG = 'The countdown now waits two seconds after the last word before it sends, so a short pause no longer cuts a sentence in half, and the button and the shortcut both still stop the recording at once whenever you press them, on a headset as well as on the built-in microphone.';
const RICH = `${LONG}\n\n- ${LONG}\n- Short item.\n\n1. ${LONG}\n\n> ${LONG}\n\n\`\`\`\nnpm run build && npm run test:affected -- --list && python3 scripts/check-ui.py --timeout 300 -- node dev/example.check.mjs OUT_DIR --with a-very-long-line-that-has-to-scroll-inside-its-own-box --and another-long-option\n\`\`\`\n\nhttps://example.com/${'a-long-address-without-a-single-space/'.repeat(8)}`;

function events(now) {
  const at = (m) => now - m * 60_000;
  const sam = { id: 'user_sam', name: 'Sam Ortiz', role: 'guest' };
  return [
    { type: 'sent', id: 'ask', at: at(12), to: ID, label: 'AD', text: LONG, author: sam },
    { type: 'reply', id: 'ask', at: at(10), file: 'ask.md', seq: null, is_final: true, text: RICH, from: 'Atlas' },
    { type: 'posted', id: 'note', at: at(5), file: 'note.md', text: RICH },
  ];
}

/** Each paragraph, list and code block of a message in `scope`: how far it stops short of the space
 *  its container gives it, and how far its longest line does. */
const measure = (page, scope) => page.evaluate((scope) => {
  const root = document.querySelector(scope);
  const parts = [...root.querySelectorAll('.msg :is(p, ul, ol, .code-block)')].filter((el) => el.checkVisibility() && el.getBoundingClientRect().height);
  return {
    overflow: root.scrollWidth - root.clientWidth,
    // What the list leaves inside its padding, and how much of it a message takes.
    unused: Math.round(root.clientWidth - parseFloat(getComputedStyle(root).paddingLeft) - parseFloat(getComputedStyle(root).paddingRight) - root.querySelector('.msg').parentElement.getBoundingClientRect().width),
    parts: parts.map((el) => {
      let box = el.parentElement;
      while (getComputedStyle(box).display === 'contents') box = box.parentElement;
      const css = getComputedStyle(box);
      const space = box.getBoundingClientRect().right - parseFloat(css.paddingRight) - parseFloat(css.borderRightWidth);
      const words = document.createRange();
      words.selectNodeContents(el);
      return {
        kind: el.className || el.localName, long: el.textContent.length > 200, msg: el.closest('.msg').dataset.msg?.replace(/#.*/, ''),
        short: Math.round(space - el.getBoundingClientRect().right),
        line: Math.round(space - Math.max(...[...words.getClientRects()].map((r) => r.right))),
      };
    }),
  };
}, scope);

async function run(engine, width, mode) {
  const name = `${engine.name()}-${mode}-${width}`;
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width, height: 1100 }, deviceScaleFactor: 1, colorScheme: 'light' });
    page.setDefaultTimeout(20_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(([key, list]) => localStorage.setItem(key, JSON.stringify(list)), [`yoke-mock-thread-${ID}`, events(Date.now())]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&agentnames&signedin=1&update=none&members=3${mode === 'guest' ? '&mode=guest' : ''}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const look = async (where, scope, ids) => {
      const got = await measure(page, scope);
      if (out) await page.screenshot({ path: `${out}/${where}-${name}${tag}.png` });
      if (process.env.SHOT_TAG === 'before') return;
      assert.equal(got.overflow, 0, `${name}: the ${where} doesn't scroll sideways`);
      assert.ok(got.unused <= 1, `${name}: the ${where} leaves ${got.unused}px beside its messages`);
      for (const id of ids) {
        const mine = got.parts.filter((p) => p.msg === id);
        for (const kind of ['p', 'ul', 'ol', 'code-block']) assert.ok(mine.some((p) => p.kind === kind), `${name}: ${where} ${id} shows a ${kind}`);
        for (const p of mine) {
          assert.ok(Math.abs(p.short) <= 1, `${name}: ${where} ${id}'s ${p.kind} stops ${p.short}px short`);
          // A space at a line's end hangs past it.
          if (p.kind === 'p' && p.long) assert.ok(p.line >= -6 && p.line < 120, `${name}: ${where} ${id}'s longest line ends ${p.line}px short`);
        }
      }
    };
    await page.locator('.thread [data-msg^="note"] .code-block').first().waitFor();
    // Only this check's conversation: the mock's own sample messages go.
    await page.evaluate(async ([id, keep]) => {
      const { chat } = await import('/src/chat.ts');
      chat.threads.set(id, chat.threads.get(id).filter((e) => keep.includes(e.id)));
      (await import('/src/app.ts')).render();
    }, [ID, ['ask', 'note']]);
    await page.waitForTimeout(700);
    await look('channel', '.thread', ['note']);
    // A notice above the message box keeps to the messages' column. One stands in for the app's own.
    const notice = await page.evaluate(() => {
      const wrap = document.querySelector('main.chat > .composer-wrap');
      const el = Object.assign(document.createElement('div'), { className: 'notice', textContent: 'Can’t reach this project.' });
      wrap.before(el);
      const [n, c] = [el, document.querySelector('.thread > .col')].map((e) => e.getBoundingClientRect());
      el.remove();
      return [n.left - c.left, n.right - c.right].map(Math.round);
    });
    if (process.env.SHOT_TAG !== 'before') assert.ok(notice.every((x) => Math.abs(x) <= 1), `${name}: a notice's edges are ${notice}px from the messages'`);
    // An open sketch may take more room than the messages have, never less, but for the few pixels
    // its own margins take in a narrow window.
    const boxWidth = () => page.locator('main.chat .composer-wrap .vc-row').evaluate((row) => row.getBoundingClientRect().width);
    const closed = await boxWidth();
    await page.locator('main.chat [aria-label="Draw on a canvas"]').click();
    // Save as draft works only once the canvas is up.
    await page.waitForFunction(() => document.querySelector('main.chat .inline-sketch .excalidraw canvas') && document.querySelector('main.chat .inline-sketch [role="status"]')?.textContent !== 'Opening your sketch…');
    const open = await boxWidth();
    if (out) await page.screenshot({ path: `${out}/sketch-${name}${tag}.png` });
    if (process.env.SHOT_TAG !== 'before') assert.ok(open >= closed - 8, `${name}: opening a sketch narrows the message box from ${closed}px to ${open}px`);
    await page.locator('main.chat .inline-sketch').getByRole('button', { name: 'Save as draft' }).click();
    await page.locator('main.chat .composer-wrap.sketching').waitFor({ state: 'detached' });
    await page.locator('.thread .thread-bar[data-thread="ask"]').click();
    await page.locator('.thread-panel .msg .code-block').first().waitFor();
    await look('thread', '.thread-list', ['ask']);
    assert.deepEqual(errors, []);
    console.log(`ok ${name}`);
  } finally { await browser.close(); }
}

for (const [engine, width, mode] of [[chromium, 1720, 'host'], [chromium, 720, 'host'], [chromium, 1280, 'guest'], [webkit, 1720, 'host'], [webkit, 720, 'host']]) await run(engine, width, mode);
