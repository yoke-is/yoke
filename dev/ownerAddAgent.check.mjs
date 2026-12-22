// Headless check: the viewer's own row in the agents panel has an Add agents button right of their
// name that opens Add agents: the host's row, and an admitted Owner's row, on top, before they have
// agents of their own. A Collaborator, who can't add agents, gets none.
//   python3 scripts/check-ui.py -- node dev/ownerAddAgent.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const heads = async (query, shot) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}${query}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const panel = page.locator('aside.panel');
    await panel.locator('.agent .caret').first().waitFor({ timeout: 15000 });
    const prompt = page.locator('.update-prompt');
    if (await prompt.count()) await prompt.locator('button').first().click();
    await page.waitForTimeout(800);
    await panel.screenshot({ path: `${out}/${shot}-${tag}.png` });
    const lines = await panel.locator('ul.agents > .owner-head').evaluateAll((els) => els.map((el) =>
      `${el.querySelector('.owner-name').textContent.trim()} ${el.querySelector('button.owner-add-agent')?.getAttribute('aria-label') ?? '-'}`));
    const add = panel.locator('button.owner-add-agent');
    let opened = null;
    if (await add.count()) {
      // Name and button share the row's line, the button just right of the name.
      const [name, button] = await Promise.all([add.locator('xpath=..').locator('.owner-name').boundingBox(), add.boundingBox()]);
      assert.ok(Math.abs(name.y + name.height / 2 - (button.y + button.height / 2)) < 3, 'button sits on the name\'s line');
      assert.ok(button.x >= name.x + name.width && button.x - (name.x + name.width) < 16, 'button sits just right of the name');
      await add.click();
      const dialog = page.locator('.dialog[aria-label^="Add agents"]');
      await dialog.waitFor({ timeout: 5000 });
      opened = await dialog.getAttribute('aria-label');
    }
    assert.deepEqual(errors, []);
    await page.close();
    return { lines, opened };
  };
  const host = await heads('', 'owner-add-agent-host');
  const owner = await heads('?mode=guest&access=owner&relay=up', 'owner-add-agent-owner');
  const collaborator = await heads('?mode=guest&relay=up', 'owner-add-agent-collaborator');
  console.log({ host, owner, collaborator });
  // dev/mock.ts's roster: nobody is signed in, so on the host Bo's agents are this Mac's own and come first.
  assert.equal(host.lines[0].startsWith('Bo Add agents to '), true, 'the owner\'s own row has the button');
  assert.ok(host.lines.slice(1).every((l) => l.endsWith(' -')), 'nobody else\'s row has it');
  assert.ok(host.opened, 'the owner\'s button opens Add agents');
  assert.match(owner.lines[0], / Add agents to /, 'the Owner\'s own row is on top, with the button');
  assert.ok(owner.lines.slice(1).every((l) => l.endsWith(' -')), 'the owner\'s people have none for the Owner');
  assert.ok(owner.opened, 'the Owner\'s button opens Add agents');
  assert.ok(collaborator.lines.every((l) => l.endsWith(' -')), 'a Collaborator gets no button');
  console.log('ok');
} finally {
  await browser.close();
}
