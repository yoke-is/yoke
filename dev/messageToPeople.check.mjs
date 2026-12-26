// Headless check: a message that names only people shows no wait for the Concierge in the host's
// window or an invited person's, while one to the Concierge beside it does, and its sender can take it back.
//   python3 scripts/check-ui.py -- node dev/messageToPeople.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
for (const mode of ['host', 'guest']) {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    // The thread is this one, whichever read asks for it.
    await page.addInitScript((mode) => {
      const author = mode === 'guest' ? { id: 'user_sam', name: 'Sam', role: 'guest' } : { name: 'DROdio', role: 'host' };
      let real;
      const thread = (to) => ['@Bo can you look at the new header?', 'Please check the new header.'].map((text, i) => ({
        type: 'sent', id: `people${i}`, at: Date.now() - 20_000 + i, text, to, label: 'Concierge', author, ...(i ? {} : { unwatched: true }),
      }));
      const invoke = async (cmd, args, options) => {
        if (cmd === 'chat_history') return thread(args.id);
        if (cmd === 'chat_poll' || cmd === 'chat_outbox') return new Promise(() => {});
        return real(cmd, args, options);
      };
      const internals = {};
      Object.defineProperty(internals, 'invoke', { get: () => invoke, set: (f) => { real = f; }, configurable: true });
      Object.defineProperty(window, '__TAURI_INTERNALS__', { get: () => internals, set: (v) => { for (const [k, f] of Object.entries(v)) internals[k] = f; }, configurable: true });
    }, mode);
    await page.goto(`${process.env.YOKE_MOCK_URL}?update=none${mode === 'guest' ? '&mode=guest' : ''}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const wait = page.locator('.working', { hasText: 'Waiting for' });
    await wait.first().waitFor();
    await page.screenshot({ path: `${out}/${mode}.png` });
    assert.equal(await wait.count(), 1, `${mode}: only the message to the Concierge waits`);
    const [people, concierge, line] = await Promise.all(['people0', 'people1'].map((id) => page.locator(`[data-msg="${id}"]`).first().boundingBox()).concat(wait.boundingBox()));
    assert.ok(people.y < concierge.y && line.y >= concierge.y, `${mode}: the wait is under the message to the Concierge`);
    // With no wait line to carry it, an invited person's Cancel is in the message's menu; the host has Delete.
    const mine = page.locator('[data-msg="people0"]').first();
    await mine.hover();
    await mine.locator('details.msg-menu > summary').click();
    const back = mine.locator('button.delete-message');
    await back.waitFor();
    assert.equal((await back.innerText()).trim(), mode === 'guest' ? 'Cancel this message' : 'Delete');
    await page.screenshot({ path: `${out}/${mode}-menu.png` });
    assert.deepEqual(errors, []);
    console.log(`${mode}: ok`);
  } finally {
    await browser.close();
  }
}
