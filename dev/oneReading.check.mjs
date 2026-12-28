// Headless check: two people's conflicting asks show side by side in the chat, each in its author's own
// words, with a side whose message isn't in the chat saying so; the held task is red on the Board and
// listed in the Inbox's Tasks that need you. The host answers it with a button or its key, takes that
// back, and under Stop the card says agents are told after Resume.
//   python3 scripts/check-ui.py -- node dev/oneReading.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { openReplies } from './threadFixture.mjs';

const out = process.argv[2] ?? 'evidence/one-reading';
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?onereading&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });

  const cards = page.locator('.reading-card');
  // One is an answer, in its question's thread; the other was posted in the channel.
  await openReplies(page, 'These two asks pull');
  await cards.nth(1).waitFor();
  assert.equal(await cards.count(), 2, 'one card per marker');

  const held = cards.filter({ has: page.locator('[data-bead-id="yoke-7k2.6"]') });
  const asks = held.locator('.reading-ask');
  assert.match(await asks.nth(0).innerText(), /Priya Nair[\s\S]*Make the countdown shorter when the transcript is confident/);
  assert.doesNotMatch(await asks.nth(0).innerText(), /invited/, 'someone who wrote has joined');
  assert.match(await asks.nth(1).innerText(), /owner[\s\S]*Keep the countdown a fixed 3 seconds/);
  assert.match(await held.innerText(), /Agents won't claim it until one reading is agreed\./);
  // The proposal is the Concierge's, under the card, and the marker itself never shows.
  const reply = page.locator('.msg.one-reading').filter({ has: held });
  assert.match(await reply.locator('.reply-body').innerText(), /^These two asks pull/);
  assert.doesNotMatch(await reply.innerText(), /yoke:one-reading/);
  await held.scrollIntoViewIfNeeded();
  await reply.screenshot({ path: `${out}/card.png` });

  const missing = cards.filter({ has: page.locator('[data-bead-id="yoke-7k2.4"]') });
  assert.match(await missing.locator('.reading-ask.missing').innerText(), /Can't show this ask/);
  assert.equal(await missing.locator('.reading-ask:not(.missing)').count(), 1);
  assert.match(await missing.innerText(), /Agents aren't held from this task\./);
  await missing.scrollIntoViewIfNeeded();
  await page.locator('.msg.one-reading').filter({ has: missing }).screenshot({ path: `${out}/card-missing-ask.png` });

  // An ask whose words can't be shown can't be picked.
  assert.equal(await missing.locator('xpath=..').getByRole('button', { name: 'Pick B' }).isDisabled(), true);

  const answers = reply.locator('.reading-answers');
  assert.deepEqual((await answers.locator('.reading-choice').allInnerTexts()).map((x) => x.replace(/\s+/g, ' ')), ['1 Agree', '2 Pick A', '3 Pick B', '5 Keep both']);
  await reply.locator('.reading-proposal').click();
  await page.keyboard.press('2');
  await answers.getByText('Me chose Pick A. The Concierge was told.').waitFor();
  assert.equal(await answers.locator('.reading-choice').count(), 0);
  assert.match(await held.innerText(), /One reading chosen for/);
  await reply.screenshot({ path: `${out}/card-answered.png` });
  await answers.getByRole('button', { name: 'Undo' }).click();
  await answers.getByText("Me took back Pick A. Work already done under it isn't undone.").waitFor();
  assert.equal(await answers.locator('.reading-choice').count(), 4, 'it can be answered again');
  await held.getByText("Agents won't claim it until one reading is agreed.").waitFor();

  const stopIs = (cmd) => page.evaluate(async (c) => {
    const s = await import('/src/stop.ts');
    if (c === 'stop') await s.stopAll('button');
    else { await (await import('/src/app.ts')).call('resume_all', { reopen: [] }); await s.loadStop(); }
  }, cmd);
  await stopIs('stop');
  await answers.getByRole('button', { name: 'Agree' }).click();
  await answers.getByText('Me chose Agree. Agents are told after Resume.').waitFor();
  assert.equal(await answers.locator('.reading-retry').count(), 0);
  await reply.screenshot({ path: `${out}/card-stopped.png` });
  await stopIs('resume');
  await answers.getByText('Me chose Agree. The Concierge was told.').waitFor();
  await answers.getByRole('button', { name: 'Undo' }).click();
  await answers.locator('.reading-choice').first().waitFor();

  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  const boardCard = page.locator('.board-view .card').filter({ hasText: 'Scale the countdown with transcript confidence' });
  await boardCard.waitFor();
  assert.equal(await page.locator("section.lane[aria-label='Blocked'] .card[data-bead-id='yoke-7k2.6']").count(), 1, 'the held task is in Blocked');
  assert.match(await boardCard.locator('p.why.needs-you').innerText(), /Two people's asks need one reading/);
  // Found and read in one step: the Board can redraw between two, and a mark that has left the page has no colour.
  const red = await (await page.waitForFunction(() => {
    const dot = document.querySelector(".board-view .card[data-bead-id='yoke-7k2.6'] .task-id-pill .dot");
    return dot && getComputedStyle(dot).backgroundColor;
  })).jsonValue();
  assert.equal(red, 'rgb(166, 27, 27)', `the held task's mark is red, got ${red}`);
  await page.screenshot({ path: `${out}/board.png` });
  await boardCard.click();
  const drawer = page.locator('.board-view .drawer');
  await drawer.getByText('Answer the card in the chat.').waitFor();
  await drawer.screenshot({ path: `${out}/board-details.png` });

  await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
  const needs = page.locator("section[aria-label='Tasks that need you'] .inbox-item").filter({ hasText: 'Scale the countdown with transcript confidence' });
  await needs.waitFor();
  await page.locator("section[aria-label='Tasks that need you']").screenshot({ path: `${out}/inbox.png` });

  assert.deepEqual(errors, []);
  console.log('PASS one reading: both asks side by side, a missing ask said so, answered, taken back and waiting for Resume, red on the Board and in the Inbox');
} finally {
  await browser.close();
}
