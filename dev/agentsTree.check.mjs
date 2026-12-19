// Headless check: every level of the agents tree opens and closes. Fully open, each level (person,
// Mac, lead, agent) sits one even 8 px step in from the one above; folding every person leaves only
// the person rows, and a reload keeps them folded. With `calm`, no agent is held, so nothing stays
// shown under a folded row.
//   python3 scripts/check-ui.py -- node dev/agentsTree.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const lines = (panel) => panel.locator('.owner-head, .mac-head, .agent').evaluateAll((els) => els.map((el) => {
  const name = (el.querySelector('.owner-name') ?? el.querySelector('.name'))?.textContent.trim();
  return { kind: el.classList.contains('owner-head') ? 'person' : el.classList.contains('mac-head') ? 'mac' : el.classList.contains('agent-child') ? 'agent' : 'lead', name, x: el.getBoundingClientRect().left, owes: el.classList.contains('mark-red') || el.classList.contains('mark-amber') };
}));
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const open = async () => {
    await page.goto(`${process.env.YOKE_MOCK_URL}?macs&signedin&calm&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('aside.panel .owner-head').first().waitFor();
    await page.waitForTimeout(600);
  };
  await open();
  const panel = page.locator('aside.panel');
  await panel.locator('.remote-cook[data-cook="ph-1"]').waitFor({ timeout: 15000 });
  await panel.screenshot({ path: `${out}/agents-tree-open${tag}.png` });
  const all = await lines(panel);
  console.log(all.map((l) => `${l.kind} ${l.name} ${l.x}`).join('\n'));
  if (!process.env.SHOT_TAG || process.env.SHOT_TAG === 'after') {
    // Under the first person: its Macs one step in, their leads two, the leads' agents three.
    const person = all[0].x;
    const steps = { person: 0, mac: 1, lead: 2, agent: 3 };
    const next = all.findIndex((l, i) => i > 0 && l.kind === 'person');
    const mine = all.slice(0, next < 0 ? all.length : next);
    for (const l of mine) assert.equal(l.x - person, steps[l.kind] * 8, `${l.kind} ${l.name} sits ${l.x - person}px in, not ${steps[l.kind] * 8}`);
    for (const label of [`${all[0].name}'s agents`, 'Agents on This Mac', 'Agents on Pool House iMac']) {
      assert.equal(await panel.locator(`button.tree-caret[aria-label="${label}"]`).getAttribute('aria-expanded'), 'true', `${label} doesn't start open`);
    }
    // Fold every person: only their rows are left, and the agents whose red or amber mark asks for someone.
    for (const b of await panel.locator('.owner-head button.tree-caret').all()) await b.click();
    await page.waitForTimeout(300);
    const folded = await lines(panel);
    const extra = folded.filter((l) => l.kind !== 'person' && !l.owes);
    assert.deepEqual(extra, [], `rows other than people, or agents asking for someone, under folded people: ${extra.map((l) => l.name)}`);
    const kept = all.filter((l) => l.owes).map((l) => l.name);
    assert.ok(kept.length > 0, 'the mock has no agent marked red or amber to keep');
    assert.deepEqual(folded.filter((l) => l.owes).map((l) => l.name), kept, 'a folded person hides an agent whose mark asks for someone');
    assert.ok(folded.length >= 1);
    await panel.screenshot({ path: `${out}/agents-tree-closed${tag}.png` });
    await open();
    assert.deepEqual((await lines(panel)).map((l) => l.name), folded.map((l) => l.name), 'a reload opened what was folded');
    assert.deepEqual(errors, []);
  }
  console.log('ok: every level opens and closes, one even step apart');
} finally {
  await browser.close();
}
