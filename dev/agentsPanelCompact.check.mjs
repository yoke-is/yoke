// Headless look at the Agents panel: every agent closed, then one opened with its caret.
//   python3 scripts/check-ui.py -- node dev/agentsPanelCompact.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(process.env.YOKE_MOCK_URL);
  await page.locator('html[data-mock-ready]').waitFor();
  const panel = page.locator('aside.panel');
  await panel.locator('.agent .caret').first().waitFor();
  // The project's own agents; other Macs and their agents keep their rows below.
  const rows = panel.locator('ul.agents:not(.remote-cook-list):not(.remote) > .agent');
  const n = await rows.count();
  assert.ok(n > 1, `${n} agents`);
  assert.equal(await panel.locator('.caret[aria-expanded="true"]').count(), 0, 'all closed by default');
  assert.equal(await panel.locator('.agent .task-pill, .agent .peek').count(), 0, 'nothing under a closed name');
  const borders = await panel.locator('.agent').evaluateAll((els) => els.map((e) => getComputedStyle(e).borderBottomWidth));
  assert.ok(borders.every((b) => b === '0px'), `no separators: ${borders}`);
  // Each closed row is one line: about the height of its name.
  const heights = await rows.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height));
  assert.ok(heights.every((h) => h < 32), `closed heights ${heights}`);
  await panel.screenshot({ path: `${out}/agents-closed.png` });
  // Open the first working agent's row.
  const target = panel.locator('.agent.busy').first();
  const name = await target.locator('.name').first().textContent();
  await target.locator('.caret').click();
  const open = panel.locator('.agent', { has: page.locator('.caret[aria-expanded="true"]') });
  await open.waitFor();
  assert.equal(await open.locator('.name').first().textContent(), name);
  await open.locator('.peek, .task-pill').first().waitFor();
  await panel.screenshot({ path: `${out}/agents-one-open.png` });
  console.log(JSON.stringify({ agents: n, closedHeights: heights.map(Math.round), opened: name }));
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
