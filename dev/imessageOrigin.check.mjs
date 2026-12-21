// Headless check of the host's message brought in from iMessage: the thread shows it with
// "From iMessage · sent <time>" above its words, and the mark itself never shows.
//   python3 scripts/check-ui.py -- node dev/imessageOrigin.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, timezoneId: 'UTC' });
  await context.addInitScript(() => {
    const at = Date.now() - 600_000;
    localStorage.setItem('yoke-mock-thread-01SEEDLOCAL', JSON.stringify([
      { type: 'sent', id: '01MSGIMSG', at, to: '01SEEDLOCAL', label: 'Concierge', author: { name: 'You', role: 'host' },
        text: '<!-- yoke:imessage {"chat":"cht_1","message":"msg_1","sent":"2026-12-21T02:00:00Z"} -->\nRunning late, start the review without me.' },
      { type: 'reply', id: '01MSGIMSG', at: at + 60_000, file: '01MSGIMSG.md', seq: null, is_final: true, text: 'Started it. I will post what it finds.' },
    ]));
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?calm`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const msg = page.locator('.msg[data-msg="01MSGIMSG"]').first();
  await msg.waitFor();
  const note = msg.locator('.imessage-origin');
  await note.waitFor();
  assert.equal((await note.textContent()).trim(), 'From iMessage · sent 2:00 AM');
  const text = await msg.innerText();
  assert.ok(!text.includes('yoke:imessage'), text);
  assert.ok(text.includes('Running late, start the review without me.'), text);
  await msg.screenshot({ path: `${out}/imessage-origin.png`, animations: 'disabled' });
  assert.deepEqual(errors, []);
  console.log('imessage origin check passed');
} finally {
  await browser.close();
}
