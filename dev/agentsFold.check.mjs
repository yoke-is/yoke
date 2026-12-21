// Headless check: in the Agents panel, the person's row and each Mac's row fold their agents from
// a caret, as the agents' own rows do, and the Macs sit indented under the person.
//   python3 scripts/check-ui.py -- node dev/agentsFold.check.mjs OUT_DIR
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
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const prompt = page.locator('.update-prompt');
  if (await prompt.count()) await prompt.locator('button').first().click();
  const panel = page.locator('aside.panel');
  await panel.locator('.remote-cook[data-cook="ph-1"]').waitFor({ timeout: 15000 });
  await page.waitForTimeout(800);
  await panel.screenshot({ path: `${out}/agents-fold-open-${tag}.png` });

  // Where each head's first mark starts: the Macs sit a step in from the person, their agents further.
  const left = (sel) => panel.locator(sel).first().evaluate((el) => Math.round(el.getBoundingClientRect().left));
  const person = await left('.owner-head .avatar');
  const thisMac = await left('.mac-head:not(.agent) .kind');
  const otherMac = await left('.remote-mac .kind');
  const lead = await left('.agent.on-mac:not(.agent-child)');
  console.log({ person, thisMac, otherMac, lead });
  assert.ok(thisMac - person >= 12, `This Mac sits in from the person (${thisMac} vs ${person})`);
  assert.equal(otherMac, thisMac, 'every Mac sits at the same step');
  assert.ok(lead - thisMac >= 12, `this Mac's lead sits in from This Mac (${lead} vs ${thisMac})`);

  const caret = (head) => panel.locator(`${head} .fold-caret`).first();
  const count = (sel) => panel.locator(sel).count();
  const here = await count('.agent.on-mac');
  const there = await count('.remote-cook');
  assert.ok(here > 0 && there > 0, 'both Macs list agents before folding');
  assert.equal(await caret('.owner-head').getAttribute('aria-expanded'), 'true');

  // Each Mac folds on its own; its row and counts stay.
  await caret('.mac-head:not(.agent)').click();
  await caret('.remote-mac').click();
  await page.waitForTimeout(300);
  await panel.screenshot({ path: `${out}/agents-fold-macs-${tag}.png` });
  const red = (sel) => panel.locator(`${sel}.mark-red`).count();
  assert.equal(await count('.agent.on-mac'), await red('.agent.on-mac'), 'a folded Mac shows only its rows that need the person');
  assert.equal(await count('.remote-cook'), await red('.remote-cook'), 'the other Mac folds the same way');
  assert.equal(await count('.mac-head'), 2, 'both Macs keep their rows');
  assert.ok(await count('.mac-head .agent-counts'), 'a folded Mac keeps its counts');

  // Shown again, then the person folds everything under them.
  await caret('.mac-head:not(.agent)').click();
  await caret('.remote-mac').click();
  await page.waitForTimeout(300);
  assert.equal(await count('.agent.on-mac'), here);
  assert.equal(await count('.remote-cook'), there);
  await caret('.owner-head').click();
  await page.waitForTimeout(300);
  await panel.screenshot({ path: `${out}/agents-fold-person-${tag}.png` });
  assert.equal(await caret('.owner-head').getAttribute('aria-expanded'), 'false');
  assert.equal(await count('.agent.on-mac:not(.mark-red), .remote-cook:not(.mark-red)'), 0, 'the folded person shows only rows that need them');
  assert.ok(await count('.owner-head .agent-counts'), 'the folded person keeps the counts');

  // The choice is kept across a reload.
  await page.reload();
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await panel.locator('.owner-head .fold-caret').first().waitFor({ timeout: 15000 });
  assert.equal(await caret('.owner-head').getAttribute('aria-expanded'), 'false', 'the fold is kept');
  await caret('.owner-head').click();
  await panel.locator('.remote-cook[data-cook="ph-1"]').waitFor({ timeout: 15000 });
  assert.deepEqual(errors, []);
  console.log('agentsFold: ok');
} finally {
  await browser.close();
}
