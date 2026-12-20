// Headless look at the Agents panel's other Macs: another Mac's agents are closed by default
// like this Mac's, the caret opens one to its task, and its live screen opens and stays open.
//   python3 scripts/check-ui.py -- node dev/remoteAgents.check.mjs OUT_DIR
// SHOTS_ONLY=1 takes the pictures without the checks (for a build from before the change).
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const check = !process.env.SHOTS_ONLY;
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const width of [760, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?update=none`);
    await page.locator('html[data-mock-ready]').waitFor();
    const group = page.locator('aside.panel .remote-cooks');
    await group.locator('.remote-cook').first().waitFor();
    await group.scrollIntoViewIfNeeded();
    await group.screenshot({ path: `${out}/remote-closed-${width}.png` });
    if (check) {
      const cooks = group.locator('.remote-cook.agent-child');
      assert.ok((await cooks.count()) > 0, 'remote cooks listed');
      assert.equal(await group.locator('.remote-cook .caret[aria-expanded="true"]').count(), 0, 'closed by default');
      assert.equal(await group.locator('.remote-cook .task-pill').count(), 0, 'nothing under a closed name');
      // Closed, the name is part of the pill that opens the row; the rename button exists only
      // once the row is open.
      assert.equal(await group.locator('.remote-cook button.name').count(), 0, 'a closed name opens the row');
      const first = cooks.first();
      assert.equal(await first.locator('.caret .name').count(), 1, 'the closed name sits in the opening pill');
      await first.locator('.caret').click();
      await group.locator('.remote-cook .caret[aria-expanded="true"]').first().waitFor();
      assert.equal(await first.locator('button.name').count(), 1, 'an open name renames');
      await group.screenshot({ path: `${out}/remote-open-${width}.png` });
      const cook = await first.getAttribute('data-cook');
      assert.equal(await first.locator('.acts button').count(), 1, 'an open remote row has its ⋯ actions');
      await first.locator('.peek').click();
      const live = page.locator('.live-view');
      await live.waitFor();
      // Opening it selects that Mac's project, whose own panel lists the same agent.
      await page.waitForTimeout(3000);
      assert.equal(await live.count(), 1, 'the live view stays open after the next render');
      assert.ok((await live.getAttribute('aria-label')).includes(cook), 'the live view is that agent\'s');
      await page.screenshot({ path: `${out}/remote-live-${width}.png` });
      assert.deepEqual(errors, []);
    }
    await page.close();
  }
  console.log(check ? 'remote agents: OK' : 'remote agents: pictures taken');
} finally {
  await browser.close();
}
