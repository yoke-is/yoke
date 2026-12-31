// Headless check: in a short chat the prompt rail's line still runs all the way down beside the
// messages, wherever its lowest mark is, and a message that @-mentions an invited person has its blue
// mark there until they read it, before the project's agents have arrived too. Only a mark near the
// line's own end stops the line early (dev/chatPanelLine.check.mjs has that case).
//   python3 scripts/check-ui.py --base origin/main -- node dev/railShortChat.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const failed = [];
for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    // The window starts in the back, so nothing on screen counts as read yet.
    await page.addInitScript(() => {
      window.__front = false;
      Document.prototype.hasFocus = () => window.__front;
    });
    await page.goto(`${process.env.YOKE_MOCK_URL}?mode=guest&access=owner&silent=1&relay=up&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('main.chat').waitFor();
    // What the project sent stays as set here: its reads stay unanswered.
    await page.evaluate(() => {
      const bridge = window.__TAURI_INTERNALS__;
      const answer = bridge.invoke;
      const held = new Set(['chat_history', 'chat_poll', 'chat_outbox', 'kitchen_status', 'guest_view']);
      bridge.invoke = (cmd, ...rest) => held.has(cmd) ? new Promise(() => {}) : answer(cmd, ...rest);
    });
    await page.waitForTimeout(300); // reads already asked for are answered first
    await page.evaluate(async () => {
      const { state, render } = await import('/src/app.ts');
      const { chat } = await import('/src/chat.ts');
      const room = state.joined[0].room;
      state.joined[0].name = 'Sam Rivera';
      state.joined[0].host = null;
      state.status.delete(room);
      chat.threads.set(room, [{ type: 'sent', id: 'hello', at: Date.now(), text: '@Sam-Rivera hello', to: 'Concierge', label: 'Concierge', author: { id: 'host', name: 'Dana', role: 'host' } }]);
      render();
    });
    await page.locator('.msg', { hasText: 'hello' }).first().waitFor();
    await page.waitForTimeout(500);
    const measure = () => page.evaluate(() => {
      const line = document.querySelector('.rail-line:not(.rail-answers)');
      const box = line.getBoundingClientRect();
      const end = getComputedStyle(line).getPropertyValue('--rail-end').trim();
      return {
        end: end ? box.y + parseFloat(end) : box.bottom,
        bottom: document.querySelector('.thread').getBoundingClientRect().bottom,
        marks: [...document.querySelectorAll('.rail-answer')].map((m) => [m.className, m.getAttribute('aria-label')]),
      };
    });
    const unread = await measure();
    await page.screenshot({ path: `${out}/rail-short-${name}${tag}-unread.png` });
    assert.deepEqual(unread.marks, [['rail-answer mention', 'Mentions you: @Sam-Rivera hello']], 'the mention has its blue mark');
    assert.ok(unread.end >= unread.bottom, `unread: the line stops ${unread.bottom - unread.end}px above the end of the chat`);
    // Read, the mark goes and the line stays.
    await page.evaluate(() => { window.__front = true; window.dispatchEvent(new Event('focus')); });
    await page.waitForFunction(() => !document.querySelector('.rail-answer'), null, { timeout: 5000 });
    const read = await measure();
    await page.screenshot({ path: `${out}/rail-short-${name}${tag}-read.png` });
    assert.ok(read.end >= read.bottom, `read: the line stops ${read.bottom - read.end}px above the end of the chat`);
    assert.deepEqual(errors, []);
    console.log(`${name}: ok`);
  } catch (error) {
    failed.push(`${name}: ${error.message}`);
  } finally {
    await browser.close();
  }
}
if (failed.length) {
  console.error(failed.join('\n'));
  process.exit(1);
}
