// Headless check: Yoke's note that an agent is busy and hasn't started on a message names no sender
// (the app reads as a project called Yoke), asks nothing of the person, and opens that agent's live
// screen. One that ends while it is on screen says how, and leads to the answer.
//   scripts/slot.sh -- python3 scripts/check-ui.py --timeout 300 --base origin/main -- env SHOT_TAG=after node dev/notStartedNote.check.mjs OUT_DIR
// With SHOT_TAG=before it takes the pictures without the checks.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const SITE = '01SEEDREMOTEREPO';
const KEY = `yoke-mock-thread-${SITE}`;
const now = Date.now();
const asked = { type: 'sent', id: '01ASKED', at: now - 900_000, to: SITE, label: 'Concierge', text: 'Fix the login page' };
const note = { type: 'agent_chat', id: 'not-picked-up-01ASKED', at: now - 300_000, from: { name: 'Yoke', project: SITE }, to: { name: 'you', project: SITE }, reply_to: '01ASKED', is_final: false, text: "<!-- yoke:needs-answer -->\nNot picked up: Concierge is busy and hasn't started on your message “Fix the login page”. Check Concierge's live screen." };
const answer = { type: 'reply', id: '01ASKED', at: now, file: '01ASKED.md', seq: null, is_final: true, text: 'The login page is fixed.' };

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(([k, t]) => localStorage.getItem(k) ?? localStorage.setItem(k, JSON.stringify(t)), [KEY, [asked, note]]);
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&project=${SITE}`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate((id) => import('/src/app.ts').then((app) => { app.select(id); app.setView('chat'); }), SITE);
  const row = page.locator(`main.chat [data-msg="${note.id}"]`);
  await row.waitFor();
  await page.waitForTimeout(1000);
  await page.screenshot({ path: `${out}/not-started-${tag}.png` });
  const shown = (await row.innerText()).replace(/\s+/g, ' ');
  console.log(shown);
  if (tag === 'after') {
    assert.doesNotMatch(shown, /Yoke/, 'the app is not named as a sender');
    assert.doesNotMatch(shown, /Needs you/);
    assert.match(shown, /Not started yet/);
    assert.match(shown, /You can wait, or look at Concierge's live screen/);
  }
  await row.locator('button.agent-needs-card').click();
  if (tag === 'after') {
    await page.locator('.live-view').waitFor();
    assert.equal(await row.count(), 1, 'the chat and the note stay');
    // Pressed again, it stays open.
    await row.locator('button.agent-needs-card').click();
    assert.equal(await page.locator('.live-view').count(), 1);
  }
  await page.waitForTimeout(1000);
  await page.screenshot({ path: `${out}/not-started-pressed-${tag}.png` });
  if (tag === 'after') await page.getByRole('button', { name: 'Close the live view' }).click();
  else await page.evaluate((id) => import('/src/app.ts').then((app) => { app.setMode({ kind: 'view' }); app.select(id); app.setView('chat'); }), SITE);
  await row.waitFor();
  await page.evaluate(([k, t]) => localStorage.setItem(k, JSON.stringify(t)), [KEY, [asked, note, answer]]);
  // Before, the note went without a word.
  if (tag === 'after') await row.getByText('Concierge has answered your message.').waitFor({ timeout: 20_000 });
  else await row.waitFor({ state: 'detached', timeout: 20_000 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${out}/not-started-answered-${tag}.png` });
  if (tag === 'after') {
    await row.getByRole('button', { name: 'Show the answer' }).click();
    await page.locator('[data-msg="01ASKED#0"]').first().waitFor();
    await page.screenshot({ path: `${out}/not-started-answer-${tag}.png` });
  }
  assert.deepEqual(errors, []);
  console.log(`ok ${tag}`);
} finally {
  await browser.close();
}
