// An invited person's long paste, shown as regular text while the message waits for the host's
// Approve, is still shown as text once the message goes, and so is the keyboard's place on it. The
// host's app gives the message a new id as it takes it. In Chromium and in WebKit (the Mac app's engine).
//   python3 scripts/check-ui.py --base origin/main -- node dev/guestPasteOpen.check.mjs
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

const NOTES = Array.from({ length: 20 }, (_, i) => `Line ${i + 1} of the call notes`).join('\n');

async function run(type) {
  const browser = await type.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&update=none&mode=guest&held`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const box = page.getByRole('textbox', { name: 'Message', exact: true });
    await box.waitFor();
    for (const words of ['Opened while it waits', 'Left as a pill']) {
      await box.fill(words);
      await box.evaluate((el, text) => {
        const clipboardData = new DataTransfer();
        clipboardData.setData('text/plain', text);
        const paste = new Event('paste', { bubbles: true, cancelable: true });
        Object.defineProperty(paste, 'clipboardData', { value: clipboardData });
        el.dispatchEvent(paste);
      }, NOTES);
      await page.locator('.composer-wrap .paste-pill').waitFor();
      await box.press('Enter');
      await page.locator('.thread .msg.pending', { hasText: words }).waitFor();
    }
    const message = (words) => page.locator('.thread .msg.me', { hasText: words });
    await message('Opened').locator('.paste-open').press('Enter');
    await page.getByRole('button', { name: 'Show as regular text' }).press('Enter');
    await message('Opened').locator('.paste-plain').waitFor();
    const focused = () => page.evaluate(() => document.activeElement.className);
    assert.equal(await focused(), 'paste-fold');

    // The host approves both: first each is said to be sent, under its new id, then the thread has it.
    await page.evaluate(() => {
      const t = window.__TAURI_INTERNALS__;
      const invoke = t.invoke.bind(t);
      const sent = [];
      let shown = false;
      t.invoke = async (cmd, args, ...rest) => {
        const answer = await invoke(cmd, args, ...rest);
        if (cmd === 'guest_view' && answer) {
          for (const m of answer.outbox) if (!sent.some((s) => s.id === m.id)) sent.push({ ...m, ack: { status: 'sent', message: `01HOST${sent.length}` } });
          return { ...answer, outbox: shown ? [] : sent };
        }
        if (cmd === 'chat_history' && shown) return [...answer, ...sent.map((m) => ({ type: 'sent', id: m.ack.message, at: m.at, text: m.text, to: args.id, label: 'Concierge', author: { id: 'user_sam', name: 'Sam', role: 'guest' } }))];
        return answer;
      };
      const changed = () => t.invoke('plugin:event|emit', { event: 'guest-changed', payload: null });
      window.__arrive = () => { shown = true; return changed(); };
      return changed();
    });
    await message('Opened').getByText('Sent', { exact: true }).waitFor();
    assert.equal(await focused(), 'paste-fold', `${type.name()}: the keyboard stays on it once it is sent`);
    await page.evaluate(() => window.__arrive());
    await page.locator('.thread .msg.pending').first().waitFor({ state: 'detached' });
    await page.locator('.thread [data-msg="01HOST1"]').waitFor();
    assert.deepEqual(
      await Promise.all(['Opened', 'Left'].map((words) => message(words).locator('.paste-plain').count())),
      [1, 0], `${type.name()}: the paste shown as text stays so, and the other stays a pill`);
    assert.equal(await message('Opened').locator('.paste-plain').textContent(), NOTES);
    assert.equal(await focused(), 'paste-fold', `${type.name()}: the keyboard stays on it once the thread has it`);
    await message('Opened').locator('.paste-fold').press('Enter');
    await message('Opened').locator('.paste-pill').waitFor();
    console.log('ok', type.name());
  } finally {
    await browser.close();
  }
}

await Promise.all([chromium, webkit].map(run));
