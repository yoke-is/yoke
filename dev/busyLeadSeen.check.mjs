// Headless check: a message to a Concierge that is mid-turn says at once that it has the message
// and where it waits; one to an idle Concierge doesn't claim that.
//   python3 scripts/check-ui.py -- node dev/busyLeadSeen.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const errors = [];
  const send = async (flags, words) => {
    const page = await (await browser.newContext({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2 })).newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&update=none${flags}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const box = page.locator('.vc-text');
    await box.waitFor();
    await box.click();
    await page.keyboard.type(words);
    await page.keyboard.press('Enter');
    const sentAt = Date.now();
    await page.locator('.msg.me .bubble').filter({ hasText: words }).last().waitFor();
    return { page, sentAt, line: () => page.locator('.working').last().textContent() };
  };

  const busy = await send('&busylead', 'Is the relay up?');
  await busy.page.waitForFunction(() => /has it, next after its current step/.test(document.querySelectorAll('.working')[document.querySelectorAll('.working').length - 1]?.textContent ?? ''), null, { timeout: 5000 });
  const tookMs = Date.now() - busy.sentAt;
  assert.ok(tookMs < 3000, `the line came ${tookMs} ms after the send`);
  assert.match(await busy.line(), /^AD has it, next after its current step, \d+ s/);
  await busy.page.locator('.thread').screenshot({ path: `${out}/busy-lead.png` });

  const idle = await send('', 'Is the relay up?');
  await idle.page.waitForTimeout(1500);
  assert.match(await idle.line(), /^Waiting for AD to pick it up, /);
  await idle.page.locator('.thread').screenshot({ path: `${out}/idle-lead.png` });

  assert.deepEqual(errors, []);
  console.log(`busy lead: line in ${tookMs} ms; idle lead: no 'has it'`);
} finally {
  await browser.close();
}
