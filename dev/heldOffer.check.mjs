// An admitted Owner's own agent the host removed, waiting for their Approve to return, reads as that,
// in Share and in the Inbox, not as a message or a new agent on the host's Mac.
// Run with scripts/check-ui.py (SHOT_DIR for the shots).
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { redrawn } from './redrawn.mjs';

const out = process.env.SHOT_DIR ?? '.';
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2 });
  await page.goto(`${process.env.YOKE_MOCK_URL}?members=3&heldoffer&relay=up&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });

  await page.locator('.side button.people-invite').click();
  const held = page.locator('.room-held', { hasText: 'scout' });
  await held.waitFor();
  const share = await held.innerText();
  console.log('share:', JSON.stringify(share));
  assert.match(share, /→ let their agent scout join/);
  assert.doesNotMatch(share, /Let scout, a Gemini agent/, 'the row names it once, not twice');
  const approveContext = JSON.parse(await held.getByRole('button', { name: 'Approve' }).getAttribute('data-yoke-context'));
  assert.equal(approveContext.purpose, "Let scout join; it runs on their Mac, and isn't asked about again");
  await redrawn(() => held.scrollIntoViewIfNeeded());
  await redrawn(() => held.locator('xpath=..').screenshot({ path: `${out}/held-offer-share.png` }));
  await page.keyboard.press('Escape');

  await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
  const requests = page.locator("section[aria-label='Requests to your agents']");
  const row = requests.locator('.inbox-request', { hasText: 'scout' });
  await row.waitFor();
  const inbox = await row.innerText();
  console.log('inbox:', JSON.stringify(inbox));
  assert.match(inbox, /→ their own agent/);
  assert.match(inbox, /Let scout, a Gemini agent on their Mac, join again\. It runs on their Mac, on their login\./);
  assert.equal(await row.getByRole('button', { name: 'Approve' }).getAttribute('title'), "Let scout join; it runs on their Mac, and isn't asked about again, in Yoke");
  await requests.screenshot({ path: `${out}/held-offer-inbox.png` });
  console.log('ok');
} finally {
  await browser.close();
}
