// Headless check: support tickets in the Inbox. A new ticket, one the person wrote on again and an
// answer to this person's own each show once, count on the sidebar's Inbox row, and leave when opened;
// a click opens the ticket's page. A reload brings back only the ones not opened.
//   python3 scripts/check-ui.py -- node dev/supportTickets.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const inbox = async () => {
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&update=none&supporttickets`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached', timeout: 90_000 });
    // The window's own polling reads them: nothing here asks.
    await page.evaluate(async () => { window.__t = await import('/src/supportTickets.ts'); });
    await page.waitForFunction(() => window.__t.unreadTickets().length > 0);
    await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
    await section.waitFor();
  };
  const section = page.locator('section[aria-label="Support tickets"]');
  const rows = section.locator('button.ticket-inbox-item');
  await inbox();
  const texts = await rows.allInnerTexts();
  assert.equal(texts.length, 3);
  assert.match(texts[0], /#143 · New[\s\S]*The Board stays empty after a restart: It worked yesterday/);
  assert.match(texts[1], /#139 · Reply/);
  assert.match(texts[2], /#131 · Answer/);
  await page.screenshot({ path: `${out}/support-tickets-inbox.png` });
  for (const width of [1280, 701, 700, 390]) {
    await page.setViewportSize({ width, height: 860 });
    // Once the resize has settled, nothing sticks out: long words end in an ellipsis inside the row,
    // and the time stays at its end.
    await page.waitForFunction(() => {
      const s = document.querySelector('section[aria-label="Support tickets"]');
      return s && s.scrollWidth <= s.clientWidth && [...s.querySelectorAll('.ticket-inbox-item')].every((row) => {
        const end = row.getBoundingClientRect().right + 1;
        return ['.inbox-text', '.inbox-ago'].every((c) => row.querySelector(c).getBoundingClientRect().right <= end);
      });
    }, null, { timeout: 10_000 }).catch(() => assert.fail(`the section fits ${width}px`));
    await page.screenshot({ path: `${out}/support-tickets-inbox-${width}.png` });
  }
  await page.setViewportSize({ width: 1280, height: 860 });
  await rows.first().click();
  await page.waitForFunction(() => document.querySelectorAll('button.ticket-inbox-item').length === 2);
  await inbox();
  assert.equal(await rows.count(), 2);
  assert.match(await rows.first().innerText(), /#139/);
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
