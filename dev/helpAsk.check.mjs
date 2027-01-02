// Headless check: the ? beside Settings → Autonomy's level boxes it, opens the Ask window with
// that selection, asks 'Tell me about this.' and shows the answer there, not in the main chat.
//   python3 scripts/check-ui.py -- node dev/helpAsk.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached', timeout: 90_000 });
  const general = async () => {
    await page.evaluate(async () => { const app = await import('/src/app.ts'); app.setMode({ kind: 'view' }); app.setView('chat'); });
    // Until its history is read, the chat shows nothing.
    await page.locator('.thread-box').locator('.chat-start, .msg').first().waitFor();
    return page.locator('.thread-box').innerText();
  };
  const before = await general();
  await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'settings' }));
  const host = page.locator('section.autonomy .help-ask-host').first();
  await host.waitFor();
  const ask = host.locator('button.help-ask');
  assert.equal(await ask.evaluate((b) => getComputedStyle(b).opacity), '0', 'hidden until hovered');
  await host.hover();
  await page.waitForFunction((b) => getComputedStyle(b).opacity === '1', await ask.elementHandle(), { timeout: 5000 })
    .catch(() => assert.fail('the ? shows while the pointer is on its box'));
  await page.screenshot({ path: `${out}/help-ask-1-hover.png` });
  await host.screenshot({ path: `${out}/help-ask-1-hover-close.png` });
  await ask.click();
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${out}/help-ask-2-box-drawing.png` });
  await page.locator('.yk-pop').waitFor();
  await page.screenshot({ path: `${out}/help-ask-3-ask-window.png` });
  const pop = page.locator('.yk-pop');
  await pop.locator('.yk-pop-turn .msg.me').filter({ hasText: 'Tell me about this.' }).waitFor({ timeout: 10_000 });
  // The mock Concierge answers: wait for its words under the question.
  await pop.locator('.yk-pop-turn .msg:not(.me):not(.progress)').first().waitFor({ timeout: 30_000 });
  const answer = await pop.locator('.yk-pop-turn').innerText();
  console.log({ selected: await pop.locator('.sel-tag').innerText(), answer: answer.slice(0, 200) });
  await page.screenshot({ path: `${out}/help-ask-4-answer.png` });
  await pop.locator('.yk-pop-close').click();
  const after = await general();
  assert.ok(!after.includes('Tell me about this.'), 'the question stays out of the main chat');
  assert.equal(after, before, 'General is unchanged');
  await page.screenshot({ path: `${out}/help-ask-5-general-unchanged.png` });
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
