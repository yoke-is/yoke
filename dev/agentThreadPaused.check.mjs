// Headless check: after six agent thread posts with no word from the person, the project chat
// shows that the agents are paused and waiting for them.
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
  await page.screenshot({ path: `${out}/agent-thread-paused.png` });
  assert.deepEqual(errors, []);
  console.log('ok: the paused line shows');
} finally {
  await browser.close();
}
