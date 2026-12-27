// Headless check of a project whose Concierge isn't running (the terminal it ran in was closed): the
// agents panel says so in plain words, without kitchen's error, whether its whole kitchen is down or
// only the Concierge exited, here and on another Mac; a project's own chat says it too. Kitchen's error
// shows only under Details, and nothing offers to start them.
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
const says = { off: "This project's agents aren't running.", 'mac-off': "Agents on imac aren't running.", closed: "This project's agents aren't running.", refused: "Yoke couldn't read this project's agents.", exited: 'Not running', 'mac-exited': 'Not running' };
const UNSAFE = "This version of Yoke can't restart them safely yet. Report a problem";
const tag = process.env.SHOT_TAG ?? 'after';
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
      await line.waitFor().catch(() => {});
      if (scheme === 'light') await page.screenshot({ path: `${out}/window-${flag}-${tag}.png`, animations: 'disabled' });
      assert.equal(await line.count(), 1, flag);
      assert.doesNotMatch(await page.locator('body').innerText(), /ERR_KITCHEN/, `${flag}: Kitchen's own error stays under Details`);
      assert.equal(await page.getByRole('button', { name: /^(Start agents|Try again)/ }).count(), 0, flag);
      assert.equal(await page.locator('.restart-chat').count(), flag === 'off' || flag === 'closed' ? 1 : 0, `${flag}: the chat says so too`);
      if (flag === 'off' || flag === 'closed') {
        const strip = page.locator('.restart-chat');
        assert.ok((await strip.innerText()).startsWith(words), flag);
        assert.equal((await strip.innerText()).replace(/\s+/g, ' ').includes(UNSAFE), flag === 'off', flag);
        await strip.locator('summary').click();
        assert.match(await strip.locator('.restart-details p').innerText(), /ERR_KITCHEN/);
        await page.evaluate(async () => (await import('/src/app.ts')).render());
        assert.equal(await strip.locator('details').evaluate((d) => d.open), true, 'a redraw keeps it open');
        assert.equal(await panel.locator('details.restart-details').evaluate((d) => d.open), false, "the panel's is its own");
        await strip.locator('summary').click();
        await page.screenshot({ path: `${out}/chat-${flag}-${scheme}-${tag}.png`, animations: 'disabled' });
      }
      assert.doesNotMatch(await panel.innerText(), /supervisor unavailable|kitchen open|No Concierge in swarm/, flag);
      // Every project's panel lists the same places: the person, This Mac, then the other Mac.
      assert.deepEqual(await panel.locator('.owner-head, .mac-head .name').evaluateAll((els) => els.map((el) => el.matches('.owner-head') ? '#' : el.textContent.trim()).slice(0, 3)), ['#', 'This Mac', 'Pool House iMac'], `${flag}: the same rows as while its agents run`);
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
