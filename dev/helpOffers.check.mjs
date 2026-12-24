// Headless check: Help's greeting lists what to try. With no piece behind an offer it shows only the chat
// box line; once the DM, ticket and logs pieces are ready, each bullet gets its button, and pressing
// one opens that piece in the project on screen with the box's first words, sending nothing to the chat.
//   python3 scripts/check-ui.py -- node dev/helpOffers.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached', timeout: 90_000 });
  await page.evaluate(async () => {
    const app = await import('/src/app.ts');
    // Yoke for Mac provides the ticket piece at start: take every piece back to see the greeting without them.
    const help = await import('/src/help.ts');
    for (const key of ['dm', 'ticket', 'logs']) help.provideHelpOffer(key, null);
    app.setMode({ kind: 'view' });
    app.setView('chat');
    await (await import('/src/chat.ts')).startHelp(app.selectedProject());
  });
  const offers = page.locator('.help-offers').last();
  await offers.waitFor();
  // The greeting is drawn once more as the page settles, which would take it from under a screenshot.
  await page.evaluate(async () => {
    const last = () => [...document.querySelectorAll('.help-offers')].at(-1);
    for (let was = null, since = 0, end = Date.now() + 5_000; Date.now() < end && !(was && Date.now() - since > 500);) {
      if (last() !== was) [was, since] = [last(), Date.now()];
      await new Promise((r) => setTimeout(r, 50));
    }
  });
  assert.equal(await offers.innerText(), 'Try:\n\nAsking me anything in the chat box below');
  assert.equal(await offers.locator('button').count(), 0, 'no button while no piece is ready');
  await offers.locator('xpath=ancestor::*[contains(@class,"msg")][1]').screenshot({ path: `${out}/help-offers-1-none-ready${tag}.png` });

  const sent = await page.evaluate(async () => {
    const help = await import('/src/help.ts');
    const app = await import('/src/app.ts');
    window.__opened = [];
    for (const key of ['dm', 'ticket', 'logs']) help.provideHelpOffer(key, (p, prefill) => window.__opened.push([key, p.id, prefill]));
    app.render();
    return app.selectedProject().id;
  });
  await offers.locator('button.help-offer').nth(2).waitFor();
  const msg = offers.locator('xpath=ancestor::*[contains(@class,"msg")][1]');
  await msg.screenshot({ path: `${out}/help-offers-2-all-ready${tag}.png` });
  assert.equal(await offers.locator('[data-offer="dm"] .person-mention').innerText(), '@DROdio');
  const thread = async () => page.locator('.thread-box').innerText();
  const before = await thread();
  for (const name of ['Send DM', 'Create ticket', 'Copy Logs']) await offers.getByRole('button', { name }).click();
  const opened = await page.evaluate(() => window.__opened);
  assert.deepEqual(opened, [
    ['dm', sent, 'Hey @DROdio, I wanted to share this with you...'],
    ['ticket', sent, 'I need support for...'],
    ['logs', sent, ''],
  ]);
  assert.equal(await thread(), before, 'nothing was added to the main chat');
  await page.setViewportSize({ width: 720, height: 860 });
  await msg.screenshot({ path: `${out}/help-offers-3-narrow${tag}.png` });
  assert.deepEqual(errors, []);
  console.log('ok', { out, opened });
} finally {
  await browser.close();
}
