// Run with: python3 scripts/check-ui.py [--base origin/main] -- node dev/ownerAgentCounts.check.mjs OUT_DIR
// An Owner's own agent is counted beside its person's name, in the agents panel's total and on the
// button that opens the folded panel, as unknown while its state isn't known. One waiting for
// Approve isn't counted. The host's window and an invited person's count the same.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Start this check with check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';

// A redraw can replace the element while its shot is taken: find it and try again.
async function shoot(at, name, tries = 5) {
  try { await at.screenshot({ path: join(output, `owner-agent-counts-${name}-${tag}.png`), animations: 'disabled' }); }
  catch (e) { if (tries < 2 || !/not attached|not visible or not an HTMLElement/.test(e.message)) throw e; await shoot(at, name, tries - 1); }
}

const windows = {
  host: { members: '3', owneragent: '1', heldoffer: '1', relay: 'up', silent: '1', update: 'none' },
  guest: { mode: 'guest', guestowneragent: '1', silent: '1', update: 'none' },
};
const browser = await chromium.launch({ headless: true });
try {
  for (const [name, params] of Object.entries(windows)) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, colorScheme: 'light' });
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const url = new URL(process.env.YOKE_MOCK_URL);
    url.search = new URLSearchParams(params);
    await page.goto(url.href);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });

    const panel = page.locator('aside.panel').first();
    await panel.locator('.owner-agents-group .owner-agent').first().waitFor();
    await panel.locator('.panel-head > .agent-counts').waitFor();
    await shoot(panel, name);
    const person = panel.locator('.owner-agents-group').getByRole('img', { name: '1 unknown', exact: true });
    assert.equal(await person.count(), 1, `${name}: the person's agent is counted beside their name`);
    const total = await panel.locator('.panel-head > .agent-counts').getAttribute('aria-label');
    console.log(`${name}: ${total}`);
    assert.match(total, /^\d+ working, \d+ (idle|stopped|idle or stopped)(, .+)?, 1 unknown$/, `${name}: the total adds it in`);

    // In a narrow window (the host's panel at its narrowest, a guest's across the window) the name and
    // its count stay whole and inside.
    await page.setViewportSize({ width: 640, height: 900 });
    const fits = await page.waitForFunction(() => {
      const head = document.querySelector('.owner-agents-head'), box = document.querySelector('aside.panel')?.getBoundingClientRect();
      if (!head || box.width === 300) return null;
      const n = head.querySelector('.agent-counts').getBoundingClientRect(), who = head.querySelector('.owner-name').getBoundingClientRect();
      return { inside: n.right <= box.right, apart: who.right <= n.left };
    }).then((x) => x.jsonValue());
    assert.deepEqual(fits, { inside: true, apart: true }, name);
    const long = await page.evaluate(() => {
      const head = document.querySelector('.owner-agents-head'), box = document.querySelector('aside.panel').getBoundingClientRect();
      const who = head.querySelector('.owner-name'), was = who.textContent;
      who.textContent = 'Maximiliana'.repeat(12);
      const n = head.querySelector('.agent-counts').getBoundingClientRect(), whole = who.scrollWidth <= who.clientWidth || getComputedStyle(who).display === 'inline';
      who.textContent = was;
      return { inside: n.right <= box.right, whole };
    });
    assert.deepEqual(long, { inside: true, whole: true }, `${name}: a long name wraps, and its count stays inside`);
    await page.setViewportSize({ width: 1280, height: 900 });

    await page.getByRole('button', { name: 'Collapse the agents panel' }).click();
    const opener = page.locator('.agents-panel-open');
    assert.match(await opener.getAttribute('aria-label'), /, 1 unknown\b/, `${name}: the folded panel's button says it too`);
    await shoot(opener, `folded-${name}`);
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('ok');
} finally {
  await browser.close();
}
