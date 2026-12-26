// Headless check: after six agent thread posts with no word from the person, the project chat
// shows that the agents are paused and waiting for them, and the Concierge's row says so without
// turning red, until the person writes. The Concierge's live view says that its own box doesn't
// resume them.
//   python3 scripts/check-ui.py -- node dev/agentThreadPaused.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&agentpaused`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const line = page.getByText('Agents paused, waiting for you.');
  await line.waitFor();
  assert.ok(await line.isVisible(), 'the paused line shows in the chat');
  const row = page.locator('.agent:not(.remote-cook)', { has: page.locator('.name:text-is("AD")') });
  assert.match(await row.getAttribute('class'), /\bmark-gray\b/, 'an idle Concierge stays gray');
  const paused = row.getByText("Agents' thread paused. To resume it, write in the message box at the bottom of Chat.");
  await paused.waitFor();
  // A redraw can replace either element between two reads, so read both until both are there.
  let words = null, panel = null;
  for (const until = Date.now() + 10_000; !(words && panel) && Date.now() < until; ) {
    [words, panel] = [await paused.boundingBox(), await row.boundingBox()];
    if (!(words && panel)) await page.waitForTimeout(100);
  }
  assert.ok(words && panel, 'the paused words and the row both have a box');
  assert.ok(words.x >= panel.x && words.x + words.width <= panel.x + panel.width + 1, 'the words fit the row');
  await page.screenshot({ path: `${out}/agent-thread-paused.png` });
  // The Concierge's live view says that its box isn't the one, and typing there changes nothing.
  await row.getByRole('button', { name: 'Details for AD' }).click();
  await page.locator('.agent:not(.remote-cook)').getByRole('button', { name: /^Live view of AD/ }).click();
  const live = page.locator('.live-view');
  const note = live.getByText("Agents' thread paused. Typing here goes to AD's terminal and doesn't resume it. Write in the message box at the bottom of Chat.");
  await note.waitFor();
  await live.locator('.live-input').fill('Testing');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('.live-input').value === '');
  assert.ok(await note.isVisible(), 'typing in the live view leaves the thread paused');
  await page.locator('.live-view.entering').waitFor({ state: 'detached' });
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${out}/agent-thread-paused-live-view.png` });
  await live.getByRole('button', { name: 'Close the live view' }).click();
  await page.getByRole("textbox", { name: "Message", exact: true }).fill('Go on.');
  await page.keyboard.press('Enter');
  await paused.waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
  console.log('ok: the paused line shows in the chat and on the Concierge row, the live view points to the chat box, and writing clears the row');
} finally {
  await browser.close();
}
