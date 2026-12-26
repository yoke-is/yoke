// Headless check: with more than one person's agents in a project, the agents panel shows a header
// per person with their agents under it, for the host and for a guest.
//   python3 scripts/check-ui.py -- node dev/ownerGroups.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const tree = async (query, shot) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}${query}`);
    await page.locator('html[data-mock-ready]').waitFor();
    const panel = page.locator('aside.panel');
    await panel.locator('.agent .caret').first().waitFor({ timeout: 15000 });
    // The update prompt sits over the top of the panel.
    const prompt = page.locator('.update-prompt');
    if (await prompt.count()) await prompt.locator('button').first().click();
    await page.waitForTimeout(800);
    await panel.screenshot({ path: `${out}/${shot}-${tag}.png` });
    const lines = await panel.locator('ul.agents:not(.remote-cook-list):not(.remote) > .owner-head, ul.agents:not(.remote-cook-list):not(.remote) > .agent').evaluateAll((els) =>
      els.map((el) => el.classList.contains('owner-head') ? `# ${el.querySelector('.owner-name').textContent.trim()}` : `${el.classList.contains('agent-child') ? '  ' : ''}${el.querySelector('.name')?.textContent.trim()}`));
    assert.deepEqual(errors, []);
    await page.close();
    return lines;
  };
  const host = await tree('', 'owner-groups-host');
  const guest = await tree('?mode=guest&relay=up', 'owner-groups-guest');
  console.log('host:', host);
  console.log('guest:', guest);
  // These follow the roster in dev/mock.ts (`status`): the lead and two agents are DROdio's, reviewer
  // is Bo's (named from this Mac's account), ops is Maximiliana's, and guest has no owner. Nobody is
  // signed in to the mock, so on the host Bo's are this Mac's own and come first; a guest's view
  // starts with the guest's own row (withViewerFirst in src/ownerLogic.ts), then the lead's owner.
  assert.equal(host[0], '# Bo', 'this Mac\'s own agents come first on the owner');
  assert.deepEqual(guest.slice(0, 2), ['# You', '# DROdio'], 'a guest sees their own row first, then the lead\'s owner');
  for (const lines of [host, guest]) {
    const heads = lines.filter((l) => l.startsWith('# '));
    assert.ok(heads.length >= 2, `a header per person: ${lines.join(' | ')}`);
    assert.equal(heads.at(-1), '# Someone unknown', 'unknown owners last');
    assert.ok(lines.indexOf('# Bo') >= 0 && lines[lines.indexOf('# Bo') + 1].trim() === 'reviewer', `Bo's agent under Bo: ${lines.join(' | ')}`);
  }
  console.log('ok');
} finally {
  await browser.close();
}
