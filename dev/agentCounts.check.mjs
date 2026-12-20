// Headless check: in the agents panel, each Mac's row counts its agents by their marks' colours
// (working green, idle gray, and waiting or needing you when one is), and each person's row counts
// all of theirs across their Macs. Every count must equal the rows drawn in that colour under it.
//   python3 scripts/check-ui.py -- node dev/agentCounts.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?macs&signedin&firstsignin&ownphoto`);
  await page.locator('html[data-mock-ready]').waitFor();
  const prompt = page.locator('.update-prompt');
  if (await prompt.count()) await prompt.locator('button').first().click();
  const panel = page.locator('aside.panel');
  await panel.locator('.remote-cook[data-cook="ph-1"]').waitFor({ timeout: 15000 });
  await page.waitForTimeout(800);
  await panel.screenshot({ path: `${out}/agent-counts-${tag}.png` });
  // Main has no counts to check: its shot is the before picture alone.
  if (tag !== 'before') await checkCounts(panel, errors);
} finally {
  await browser.close();
}

async function checkCounts(panel, errors) {
  // Each heading with what it says and what the rows under it (to the next heading of its kind) show.
  const read = () => panel.locator('ul.agents').first().evaluate((ul) => {
    const shown = (el) => Object.fromEntries([...el.querySelectorAll(':scope .agent-counts > .agent-count')].map((c) => [c.className.match(/count-(\w+)/)[1], Number(c.textContent)]));
    const tally = (rows) => {
      const t = {};
      for (const r of rows) {
        const m = r.className.match(/(?:^|\s)mark-(\w+)/);
        if (m) t[m[1]] = (t[m[1]] ?? 0) + 1;
      }
      return t;
    };
    const items = [...ul.children];
    const out = [];
    items.forEach((li, i) => {
      const person = li.classList.contains('owner-head');
      const mac = li.classList.contains('mac-head');
      if (!person && !mac) return;
      const rows = [];
      for (const next of items.slice(i + 1)) {
        if (next.classList.contains('owner-head') || (mac && next.classList.contains('mac-head'))) break;
        if (next.matches('li.agent:not(.remote-mac)')) rows.push(next);
        rows.push(...next.querySelectorAll('li.agent.remote-cook'));
      }
      out.push({ head: (li.querySelector('.owner-name, .name')?.textContent ?? '').trim(), shown: shown(li), rows: tally(rows), label: li.querySelector('.agent-counts')?.getAttribute('aria-label') ?? null });
    });
    return out;
  });
  const heads = await read();
  for (const h of heads) {
    console.log(`${h.head}: shows ${h.label}; rows ${JSON.stringify(h.rows)}`);
    for (const color of ['green', 'gray', 'amber', 'red']) {
      assert.equal(h.shown[color] ?? 0, h.rows[color] ?? 0, `${h.head}: ${color} count ${h.shown[color] ?? 0}, rows ${h.rows[color] ?? 0}`);
    }
    assert.ok(h.label, `${h.head} has no counts`);
  }
  assert.deepEqual(heads.map((h) => h.head), ['DROdio', 'This Mac', 'Pool House iMac', 'Mark Ku']);
  const total = (name) => heads.find((h) => h.head === name).shown;
  const sum = (a, b) => Object.fromEntries(['green', 'gray', 'amber', 'red'].map((c) => [c, (a[c] ?? 0) + (b[c] ?? 0)]));
  const person = total('DROdio');
  assert.deepEqual(Object.fromEntries(['green', 'gray', 'amber', 'red'].map((c) => [c, person[c] ?? 0])), sum(total('This Mac'), total('Pool House iMac')), "the person's row is the sum of their Macs'");
  assert.deepEqual(errors, []);
  console.log('agent counts check passed');
}
