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
  // The panel is drawn again on each status poll, so a screenshot of the element can land on one
  // that was just replaced; a shot of the page where the panel is can't.
  const shot = async (path) => page.screenshot({ path, clip: await panel.boundingBox() });
  await panel.locator('.agent .caret').first().waitFor();
  // The project's own agents; other Macs and their agents keep their rows below.
  const rows = panel.locator('ul.agents:not(.remote-cook-list):not(.remote) > .agent:not(.mac-head)');
  // Rows change once the tasks are read: a closed agent on a task then shows its task's pill in
  // place of its name. Check the panel as it stays, not as it first draws.
  const onTask = rows.filter({ has: page.locator(':scope > .who > .task-pill') });
  await onTask.first().waitFor();
  assert.ok(await onTask.count() > 1, 'closed rows on a task');
  assert.equal(await onTask.locator('.who .name').count(), 0, 'a closed row on a task shows its pill, not its name');
  const n = await rows.count();
  assert.ok(n > 1, `${n} agents`);
  assert.equal(await panel.locator('.caret[aria-expanded="true"]').count(), 0, 'all closed by default');
  // A held agent keeps saying why when closed: a person must act on it, so it is never hidden.
  const unheld = rows.filter({ hasNot: page.locator('.now') });
  assert.ok(await unheld.count() < n, 'the mock has a held agent');
  assert.equal(await unheld.locator(':scope > .task-pill, .peek').count(), 0, 'nothing under a closed row');
  // No lines between any agents in the panel, other Macs' included.
  const borders = await panel.locator('.agent').evaluateAll((els) => els.map((e) => getComputedStyle(e).borderBottomWidth));
  assert.ok(borders.every((b) => b === '0px'), `no separators: ${borders}`);
  // Each closed row is one line, unless it says why it's held: about 31px with a name, 33px with a
  // task's pill; a held row's reason, on a line of its own, makes it about 58.
  const heights = await rows.evaluateAll((els) => els.filter((e) => !e.querySelector('.now')).map((e) => e.getBoundingClientRect().height));
  assert.ok(heights.length > 1 && heights.every((h) => h < 40), `closed heights ${heights}`);
  const held = await rows.locator('.now').allTextContents();
  await shot(`${out}/agents-closed.png`);
  // Open the first working agent's row.
  const target = panel.locator('.agent.busy').first();
  const name = (await target.locator('.caret').getAttribute('aria-label')).replace(/^Details for /, '');
  await target.locator('.caret').click();
  const open = panel.locator('.agent', { has: page.locator('.caret[aria-expanded="true"]') });
  await open.waitFor();
  assert.equal(await open.locator('.name').first().textContent(), name);
  await open.locator('.peek, .task-pill').first().waitFor();
  await shot(`${out}/agents-one-open.png`);
  // Beside an open name, the role and model give way: the name is never cut, and they stay on one line.
  for (const width of [760, 1024, 1440]) {
    await page.setViewportSize({ width, height: 860 });
    const fit = await open.locator('.who').evaluate((who) => {
      const cut = (e) => !!e && e.scrollWidth > e.clientWidth;
      const role = who.querySelector('.role');
      const tall = (e) => e.getBoundingClientRect().height;
      const name = who.querySelector('.name');
      if (!name) return { noName: true };
      return { nameCut: cut(name) || cut(name.querySelector('.label')), oneLine: !role || tall(role) < tall(name) * 1.5, role: role?.textContent };
    });
    assert.ok(!fit.noName, `no name in the open row at ${width}px`);
    assert.ok(fit.role, `role shown at ${width}px`);
    assert.equal(fit.nameCut, false, `name cut at ${width}px`);
    assert.ok(fit.oneLine, `role wraps at ${width}px: ${fit.role}`);
  }
  // The agent's line starts with a monitor icon, level with its first line; the icon opens its live view.
  const peek = open.locator('.peek');
  await peek.locator('.preview .line').first().waitFor();
  const at = await peek.evaluate((p) => {
    const [i, l] = ['.icon', '.preview .line'].map((s) => p.querySelector(s).getBoundingClientRect());
    return { gap: l.left - i.right, off: (i.top + i.bottom) / 2 - (l.top + l.bottom) / 2 };
  });
  assert.ok(at.gap >= 3 && at.gap <= 10, `icon ${at.gap}px left of the line`);
  assert.ok(Math.abs(at.off) <= 1.5, `icon ${at.off}px off the line's middle`);
  await shot(`${out}/agents-live-line.png`);
  await peek.locator('.icon').click();
  await page.locator('.live-view:not(.entering)').waitFor();
  await page.screenshot({ path: `${out}/agents-live-view.png` });
  console.log(JSON.stringify({ agents: n, closedHeights: heights.map(Math.round), held, opened: name }));
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
