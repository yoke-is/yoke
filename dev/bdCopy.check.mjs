// Headless check: the Board of a project moved to its server says what this Mac's bd copy found,
// naming each task, epic and memory by its pill, which opens it. "Got it" clears the tasks it put
// back while what only bd has stays listed.
//   python3 scripts/check-ui.py -- node dev/bdCopy.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

/** How every pill in the app names the mock's saved memory `crawl-rate-cap`. */
const MEMORY = 'mem-19so7v72';
const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?bdcopy&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  const note = page.locator('.board .bd-copy');
  await note.waitFor();
  const pills = () => note.locator('p').evaluateAll((ps) => ps.map((p) => [...p.querySelectorAll('.pill-id, .mem-pill')].map((e) => e.textContent)));
  await note.locator('.mem-pill').waitFor();
  // The memory's pill is the compact id the rest of the app shows for it; its key is in the tooltip.
  assert.deepEqual(await pills(), [['task-7k2.4'], ['epic-7k2', MEMORY]]);
  assert.match(await note.locator('.mem-pill').getAttribute('title'), /^crawl-rate-cap$/m);
  assert.doesNotMatch(await note.textContent(), /yoke-|crawl-rate-cap/, 'no raw id or key');
  await page.screenshot({ path: `${out}/bd-copy-board.png` });
  await note.screenshot({ path: `${out}/bd-copy-note.png` });

  await note.locator('.bd-copy-seen').click();
  await note.locator('p', { hasText: 'put it back' }).waitFor({ state: 'detached' });
  assert.deepEqual(await pills(), [['epic-7k2', MEMORY]]);
  assert.equal(await note.locator('.bd-copy-seen').count(), 0, 'nothing left to mark seen');
  await note.screenshot({ path: `${out}/bd-copy-seen.png` });

  await note.locator('.pill-open').click();
  await page.locator('.drawer-head .pill-id', { hasText: 'epic-7k2' }).waitFor();
  await page.locator('.drawer button.close').click();
  await note.locator('.mem-pill').click();
  await page.locator('main.memory').waitFor();

  assert.deepEqual(errors, []);
  console.log('bd copy check: ok');
} finally {
  await browser.close();
}
