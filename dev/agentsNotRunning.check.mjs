// Headless check of a project whose Concierge isn't running (the terminal it ran in was closed): the
// agents panel says so in plain words, without kitchen's error, whether its whole kitchen is down or
// only the Concierge exited, here and on another Mac.
//   python3 scripts/check-ui.py -- node dev/agentsNotRunning.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
/** The panel's picture, taken again when a poll drew a new panel in place of the one being taken. */
const shoot = async (panel, path) => {
  for (let left = 5; ; left--) {
    try { return await panel.screenshot({ path, animations: 'disabled' }); } catch (e) { if (!left || !/not attached/.test(e.message)) throw e; }
  }
};
const says = { off: "This project's agents aren't running.", 'mac-off': "Agents on imac aren't running.", exited: 'Not running', 'mac-exited': 'Not running' };
try {
  const errors = [];
  for (const scheme of ['light', 'dark']) {
    for (const [flag, words] of Object.entries(says)) {
      const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: scheme })).newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${process.env.YOKE_MOCK_URL}?restart=${flag}`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      const panel = page.locator('aside.panel');
      // The other Mac's agents are read some seconds after this one's.
      const line = panel.getByText(words, { exact: true });
      await line.waitFor();
      assert.equal(await line.count(), 1, flag);
      assert.doesNotMatch(await panel.innerText(), /supervisor unavailable|kitchen open|No Concierge in swarm/, flag);
      const [b, box] = [await line.boundingBox(), await panel.boundingBox()];
      assert.ok(b.x >= box.x && b.x + b.width <= box.x + box.width, `${flag}: the words fit the panel`);
      await shoot(panel, `${out}/not-running-${flag}-${scheme}.png`);
      await page.close();
    }
  }
  assert.deepEqual(errors, []);
  console.log('agents not running check passed');
} finally {
  await browser.close();
}
