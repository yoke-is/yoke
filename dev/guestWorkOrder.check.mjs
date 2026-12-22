import assert from 'node:assert/strict';
// Run: python3 scripts/check-ui.py -- node dev/guestWorkOrder.check.mjs OUT_DIR
// Show: a guest's Backlog cards say their place in the agents' line, under a note on how it's ordered;
// the host's board has neither.
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright-core';
const out = process.argv[2] ?? '.';
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const board = async (query, shot) => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}${query}`);
    await page.locator('html[data-mock-ready]').waitFor();
    await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
    await page.locator('.board-view .lane-backlog .card').first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${out}/${shot}.png` });
    const places = await page.locator('.board-view .lane-backlog .card .work-order').allTextContents();
    const note = await page.locator('.board-view .lane-order-note').allTextContents();
    assert.deepEqual(errors, []);
    await page.close();
    return { places, note };
  };
  const guest = await board('?mode=guest&relay=up&silent=1&update=none', 'guest-work-order');
  const host = await board('?silent=1&update=none', 'host-board');
  console.log('guest places:', guest.places);
  console.log('guest note:', guest.note);
  assert.ok(guest.places.length > 0, 'a guest sees places in line');
  assert.equal(guest.places.filter((p) => p === 'Next for an agent').length, 1, 'one card is next');
  assert.equal(guest.note.length, 1, 'one note on how the line is ordered');
  assert.deepEqual(host.places, [], 'the owner board shows no places');
  assert.deepEqual(host.note, [], 'the owner board shows no note');
  console.log('ok');
} finally {
  await browser.close();
}
