// Headless check: the host posts into the agents' thread from the Agent-to-agent chat log, and the
// post shows in the log; an invited person has no box to post to the agents from.
//   python3 scripts/check-ui.py -- node dev/agentThreadCompose.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const NAME = 'Agent-to-agent chat log';
const browser = await chromium.launch();

async function openLog(query) {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 2 });
  page.setDefaultTimeout(30_000);
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&agentchats${query}`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.getByRole('button', { name: NAME, exact: true }).first().click();
  const panel = page.getByRole('complementary', { name: NAME });
  await panel.waitFor();
  return { page, panel };
}

try {
  const { page, panel } = await openLog('');
  const box = panel.getByRole('textbox', { name: "Post to the agents' thread" });
  await box.waitFor();
  await box.fill('@AP');
  await box.press('Enter');
  await panel.getByRole('alert').filter({ hasText: 'Write something after the names.' }).waitFor();
  assert.equal(await box.inputValue(), '@AP', 'a refused post stays in the box');
  await box.fill('@AP @app what should go first?');
  await panel.getByRole('button', { name: 'Post', exact: true }).click();
  await panel.locator('.agent-chat-log').getByText('what should go first?').first().waitFor();
  assert.equal(await box.inputValue(), '', 'the box empties once the post went');
  await page.screenshot({ path: `${out}/agent-thread-compose-host.png` });
  assert.deepEqual(page.errors, []);
  console.log('ok: the host posts into the thread');

  // The room never carries what agents say to each other, so an invited person has no log to
  // open and nowhere to post to the agents from.
  const guest = await browser.newPage({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 2 });
  await guest.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&agentchats&mode=guest`);
  await guest.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await guest.getByRole('textbox').first().waitFor();
  assert.equal(await guest.getByRole('button', { name: NAME, exact: true }).count(), 0, 'no log for a guest');
  assert.equal(await guest.getByRole('textbox', { name: "Post to the agents' thread" }).count(), 0, 'no box for a guest');
  await guest.screenshot({ path: `${out}/agent-thread-compose-guest.png` });
  console.log('ok: a guest has no box to post to the agents from');
} finally {
  await browser.close();
}
