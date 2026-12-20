// Headless check: the Board of a project moved to its server says what this Mac's bd copy found,
// and "Got it" clears the tasks it put back while what only bd has stays listed.
//   python3 scripts/check-ui.py -- node dev/bdCopy.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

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
  assert.deepEqual(await note.locator('p').allTextContents(), [
    '1 task or memory in bd on this Mac didn\'t match the project server. bd only copies the server here, so Yoke put it back to what the server says: yoke-a1.',
    '2 tasks or memories are in bd on this Mac but not on the project server, so no one else sees them: yoke-b2, yoke-b3.',
  ]);
  await page.screenshot({ path: `${out}/bd-copy-board.png` });
  await note.screenshot({ path: `${out}/bd-copy-note.png` });

  await note.locator('.bd-copy-seen').click();
  await note.locator('p', { hasText: 'put it back' }).waitFor({ state: 'detached' });
  assert.deepEqual(await note.locator('p').allTextContents(), [
    '2 tasks or memories are in bd on this Mac but not on the project server, so no one else sees them: yoke-b2, yoke-b3.',
  ]);
  assert.equal(await note.locator('.bd-copy-seen').count(), 0, 'nothing left to mark seen');
  await note.screenshot({ path: `${out}/bd-copy-seen.png` });

  assert.deepEqual(errors, []);
  console.log('bd copy check: ok');
} finally {
  await browser.close();
}
