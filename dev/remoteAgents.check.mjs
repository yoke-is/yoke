// Headless look at the Agents panel's other Macs: another Mac's agents are closed by default
// like this Mac's, showing its task's pill or, with no task, its name; the caret opens one, and its
// live screen opens and stays open.
//   python3 scripts/check-ui.py -- node dev/remoteAgents.check.mjs OUT_DIR   (ENGINE=webkit for WebKit)
// SHOTS_ONLY=1 takes the pictures without the checks (for a build from before the change).
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const check = !process.env.SHOTS_ONLY;
const browser = process.env.ENGINE === 'webkit' ? await webkit.launch({ headless: true })
  : await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
// The panel is drawn again as things are read, which can replace the element in the middle of its
// picture: that picture is taken again.
const shoot = async (locator, path) => {
  const until = Date.now() + 10_000;
  for (;;) {
    try {
      return await locator.screenshot({ path });
    } catch (e) {
      if (Date.now() > until || !/not attached to the DOM|not visible or not an HTMLElement/.test(e.message)) throw e;
    }
  }
};
try {
  for (const width of [760, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?update=none`);
    await page.locator('html[data-mock-ready]').waitFor();
    const group = page.locator('aside.panel .remote-cooks');
    // The rows come first, by name; those on a task change to its pill once the tasks are read.
    await group.locator('.remote-cook .task-pill').first().waitFor();
    await shoot(group, `${out}/remote-closed-${width}.png`);
    if (check) {
      const cooks = group.locator('.remote-cook.agent-child');
      assert.ok((await cooks.count()) > 0, 'remote cooks listed');
      assert.equal(await group.locator('.remote-cook .caret[aria-expanded="true"]').count(), 0, 'closed by default');
      const closed = await cooks.evaluateAll((rows) => rows.map((row) => ({ cook: row.dataset.cook, name: !!row.querySelector('.caret .name'), pill: !!row.querySelector('.task-pill') })));
      assert.deepEqual(closed.filter((row) => row.name === row.pill), [], 'a closed row shows its task\'s pill or its name, never both');
      assert.ok(closed.some((row) => row.name), 'a closed agent with no task keeps its name');
      // The rename button exists only once the row is open.
      assert.equal(await group.locator('.remote-cook button.name').count(), 0, 'a closed row has no rename button');
      const first = cooks.first();
      await first.locator('.caret').click();
      await group.locator('.remote-cook .caret[aria-expanded="true"]').first().waitFor();
      assert.equal(await first.locator('button.name').count(), 1, 'an open name renames');
      await shoot(group, `${out}/remote-open-${width}.png`);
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
