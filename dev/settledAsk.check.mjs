// Headless check that a question its agent later settled says so under it, with a pill to the
// message that settled it.
//   python3 scripts/check-ui.py -- node dev/settledAsk.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { openAgentLog } from './openAgentLog.mjs';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?settled`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const question = page.locator('[data-msg^="01MA7K4A30SQ542A3WYBX82W3A"]').first();
  // A settled question folds away with the agent's other updates.
  await page.locator('.chat-fold', { has: question }).locator('summary.chat-fold-line').click();
  await question.waitFor();
  await page.screenshot({ path: `${out}/settled-ask-${tag}.png` });
  if (tag === 'after') {
    const note = page.locator('.working.note.settled');
    assert.equal(await note.count(), 1, 'one settled mark');
    assert.equal(await note.textContent(), 'Settled in msg-BX82W3B');
    // The mark stands right under the question it settles.
    assert.equal(await note.evaluate((n) => n.previousElementSibling?.getAttribute('data-msg')?.split('#')[0]), '01MA7K4A30SQ542A3WYBX82W3A');
    await note.locator('.msg-pill').click();
    await page.locator('[data-msg^="01MA7K4A30SQ542A3WYBX82W3B"].shown').waitFor({ timeout: 5000 });
    // In the agents' log, the pill opens the line that settled it, in the log itself.
    await openAgentLog(page);
    const mark = page.locator('details[data-msg="01MA7K4A30SQ542A3WYBX82W3C"] .agent-chat-settled');
    await mark.waitFor();
    assert.equal(await mark.textContent(), 'Settled in msg-BX82W3D');
    await page.screenshot({ path: `${out}/settled-agent-log-${tag}.png` });
    await mark.locator('.msg-pill').click();
    await page.locator('details[data-msg="01MA7K4A30SQ542A3WYBX82W3D"][open]').waitFor({ timeout: 5000 });
    assert.equal(await page.evaluate(() => document.activeElement?.closest('[data-msg]')?.getAttribute('data-msg')), '01MA7K4A30SQ542A3WYBX82W3D', 'the settling line has the focus');
    await page.screenshot({ path: `${out}/settled-agent-log-opened-${tag}.png` });
  }
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
