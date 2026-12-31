// Run with: python3 scripts/check-ui.py [--base origin/main] -- node dev/ownerAgents.check.mjs OUT_DIR
// The host's agents panel lists an admitted Owner's own agents under that person: the approved
// one with Stop and Remove inside its row, by mouse and by keyboard, the one waiting for Approve marked so
// and with nothing to open, neither said to be working or idle.
// Remove first asks, saying only that person can bring the agent back; Cancel keeps it, and
// answering Remove takes it out.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Start this check with check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';

const mockUrl = new URL(process.env.YOKE_MOCK_URL);
mockUrl.search = new URLSearchParams({ members: '3', owneragent: '1', heldoffer: '1', relay: 'up', silent: '1', update: 'none' });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2, colorScheme: 'light' });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(mockUrl.href);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });

  const group = page.locator('.owner-agents-group');
  await group.waitFor();
  const owner = (await group.locator('.owner-agents-head .owner-name').innerText()).trim();
  console.log(`Owner: ${JSON.stringify(owner)}`);
  assert.equal(owner, 'Sam Ortiz');
  assert.equal(await group.locator('.owner-agents-head').count(), 1, "one Owner's group");
  const rows = await group.locator('.owner-agent').allInnerTexts();
  console.log(`Rows: ${JSON.stringify(rows)}`);
  assert.equal(rows.length, 2);
  const [finch, scout] = rows.map((r) => r.replace(/\s+/g, ' ').trim());
  assert.equal(finch, "finch On Sam Ortiz's Mac. Yoke can't see what it's doing yet.");
  assert.equal(scout, 'scout Waiting for your Approve in Share');
  assert.equal(await group.locator('.owner-agent.waiting button').count(), 0, 'a waiting agent has nothing to open');
  await group.screenshot({ path: join(output, `owner-agents-${tag}.png`), animations: 'disabled' });
  await page.locator('aside.panel').first().screenshot({ path: join(output, `owner-agents-panel-${tag}.png`), animations: 'disabled' });

  // The row opens and closes by keyboard, keeping focus, and by mouse.
  const caret = group.getByRole('button', { name: 'Details for finch' });
  const inside = () => group.locator('.owner-offer-actions button').allInnerTexts();
  await caret.focus();
  for (const [press, shown] of [['Enter', ['Stop', 'Remove']], ['Space', []]]) {
    await page.keyboard.press(press);
    assert.deepEqual(await inside(), shown, press);
    assert.ok(await caret.evaluate((b) => b === document.activeElement), `${press} keeps focus on the row`);
  }
  await caret.click();
  assert.deepEqual(await inside(), ['Stop', 'Remove']);
  await page.locator('aside.panel').first().screenshot({ path: join(output, `owner-agent-open-${tag}.png`), animations: 'disabled' });

  // Stop ends what the project's messages have it doing, and leaves it in the project.
  await group.locator('.owner-agent-stop').click();
  await page.getByText(/^Messages from .+ give finch nothing more to do for now\. Anything under way ends once Sam Ortiz's Mac hears\. finch stays in the project\.$/).first().waitFor();
  assert.deepEqual(await page.evaluate(() => window.mockOwnerAgentCalls), [['stop', 'm0', 'finch']]);
  assert.equal(await group.locator('.owner-agent', { hasText: 'finch' }).count(), 1, 'Stop leaves the agent in the project');

  await group.locator('.owner-agent-remove').click();
  const dialog = page.locator('dialog.confirm-dialog');
  await dialog.waitFor();
  const asked = (await dialog.innerText()).replace(/\s+/g, ' ').trim();
  console.log(`Asked: ${JSON.stringify(asked)}`);
  assert.match(asked, /^Remove finch from .+\? finch runs on Sam Ortiz's Mac\. Only Sam Ortiz can bring it back to this project\. You can't add it again yourself\. Cancel Remove$/);
  await dialog.screenshot({ path: join(output, `owner-agent-remove-${tag}.png`), animations: 'disabled' });
  await dialog.locator('.confirm-dialog-cancel').click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await group.locator('.owner-agent', { hasText: 'finch' }).count(), 1, 'Cancel keeps the agent');

  await group.locator('.owner-agent-remove').click();
  await dialog.locator('.confirm-dialog-yes').click();
  await group.locator('.owner-agent', { hasText: 'finch' }).waitFor({ state: 'detached' });
  assert.deepEqual((await group.locator('.owner-agent .name').allInnerTexts()), ['scout']);
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
