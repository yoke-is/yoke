// The release scenes that frame part of the Board's drawer, or another Mac's agents in the Agents
// panel, hold up while that part redraws: it is replaced a few times just after it opens, which in
// CI's capture has failed them with "not attached to the DOM" or "Nothing to capture". Here the app
// also redraws every 30 ms, so a scene that scrolls or measures a node a redraw then replaces fails
// some of its runs.
// Run: python3 scripts/check-ui.py --timeout 600 -- node dev/drawerScenes.check.mjs
import { chromium } from 'playwright-core';
import { SCENES } from '../scripts/screenshots/release-scenes.mjs';
import { measured, ready, sceneClip } from '../scripts/screenshots/release-features.mjs';
if (!process.env.YOKE_MOCK_URL) throw Error('Set YOKE_MOCK_URL');
const url = new URL(process.env.YOKE_MOCK_URL);
const ids = ['epic-discussion', 'task-page', 'responsible-first', 'task-assignee', 'audit-log', 'audit-fields', 'remote-agents'];
const runs = 10;
const failed = [];
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}) });
try {
  for (let i = 0; i < runs; i++) for (const id of ids) {
    // As release-features.mjs opens each scene.
    const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 2, reducedMotion: 'reduce', timezoneId: 'UTC' });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    try {
      await page.goto(`${url.href}?hooli=1&signedin=1&silent=1&update=none&${SCENES[id].query ?? ''}`);
      await page.locator('html[data-mock-ready] .window').waitFor();
      await page.evaluate(async () => {
        const { render } = await import('/src/app.ts');
        const every = setInterval(render, 30);
        setTimeout(() => clearInterval(every), 4000);
      });
      const { selector, pad = 16 } = await SCENES[id].run({ page });
      // Measured as a capture does, a moment after the scene returns: the drawer's own redraws land there.
      await ready(page, selector, SCENES[id].steps);
      await measured(page, SCENES[id].steps, await sceneClip(page, id, selector, pad));
    } catch (e) {
      failed.push(`${id}, run ${i + 1}: ${e.message.split('\n')[0]}`);
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
}
if (failed.length) throw Error(`${failed.length} of ${runs * ids.length} scene runs failed:\n${failed.join('\n')}`);
console.log(`ok: ${ids.join(' and ')}, ${runs} runs each, under redraws`);
