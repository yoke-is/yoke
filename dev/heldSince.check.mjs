// A message held for the host's Approve says how long it has waited, in Share and in the Inbox.
// Run with scripts/check-ui.py (SHOT_DIR for the shots).
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { redrawn } from './redrawn.mjs';

const out = process.env.SHOT_DIR ?? '.';
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2 });
  // &members holds Wren's message (2 h ago); &held adds Sam's to @AD (12 min ago).
  await page.goto(`${process.env.YOKE_MOCK_URL}?members=3&held&relay=up&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();

  // Invite people opens Share, which reads the room, which also gives the Inbox its held messages.
  await page.locator('.side button.people-invite').click();
  const held = page.locator('.room-held');
  await held.first().waitFor();
  const share = await held.evaluateAll((rs) => rs.map((r) => r.querySelector('.room-held-since')?.textContent ?? null));
  console.log('share:', JSON.stringify(share));
  assert.deepEqual([...share].sort(), ['held 12 min ago', 'held 2 h ago']);
  await redrawn(() => held.first().scrollIntoViewIfNeeded());
  await redrawn(() => held.first().locator('xpath=..').screenshot({ path: `${out}/held-since-share.png` }));
  await page.keyboard.press('Escape');

  await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
  const requests = page.locator("section[aria-label='Requests to your agents']");
  await requests.locator('.inbox-held-since').first().waitFor();
  const inbox = await requests.locator('.inbox-request').evaluateAll((rs) => rs.map((r) => r.querySelector('.inbox-held-since')?.textContent ?? null));
  console.log('inbox:', JSON.stringify(inbox));
  assert.deepEqual([...inbox].sort(), ['held 12 min ago', 'held 2 h ago']);
  await requests.screenshot({ path: `${out}/held-since-inbox.png` });
} finally {
  await browser.close();
}
