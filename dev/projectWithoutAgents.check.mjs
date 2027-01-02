// Headless check: on a Mac with none of the agents' tools, a person makes a project without setting any
// up, writes in it and invites someone; setting agents up later starts them in that project.
//   python3 scripts/check-ui.py -- node dev/projectWithoutAgents.check.mjs OUT_DIR
// Mock: ?mode=fresh is that Mac, with no projects.
import { mkdir } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const shot = (name) => page.screenshot({ path: `${out}/${name}.png` });
  await page.goto(`${process.env.YOKE_MOCK_URL}?mode=fresh&relay=up&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.getByText("You don't need agents to make one.").waitFor();
  await shot('1-welcome');
  await page.getByRole('button', { name: 'Start a project', exact: true }).click();
  const setup = page.locator('.first-run-setup');
  await setup.locator('.first-run-parts li').first().waitFor();
  assert.equal(await setup.locator('.first-run-parts li.done').count(), 0, 'this Mac has none of the tools');
  assert.match(await setup.innerText(), /You don't need agents to make a project\./);
  await shot('2-no-agents-needed');

  await setup.getByRole('button', { name: 'Make a project without agents', exact: true }).click();
  await page.locator('main input[name=name]').fill('Garden');
  const alone = page.getByRole('checkbox', { name: 'Make it without agents' });
  await page.getByText("This Mac isn't set up for agents.").waitFor();
  assert.deepEqual([await alone.isChecked(), await alone.isDisabled()], [true, true]);
  await shot('3-name-it');
  await page.locator('main').getByRole('button', { name: 'Add project', exact: true }).click();
  await page.locator('.app-bar h1', { hasText: 'Garden' }).waitFor();
  const none = page.locator('aside.panel .no-agents');
  await none.waitFor();
  await page.waitForTimeout(500);
  await shot('4-project');
  assert.deepEqual((await page.locator('main .error').allTextContents()).filter(Boolean), [], 'nothing failed');

  const box = page.locator('.vc-text[data-placeholder="Message Garden in #General"]');
  await box.waitFor();
  await page.getByRole('heading', { name: 'Say something to the people here' }).waitFor();
  await box.fill('Shall we start with the beds?');
  await box.press('Enter');
  await page.locator('main').getByText('Shall we start with the beds?').first().waitFor();
  await page.waitForTimeout(500);
  assert.equal(await page.locator('main .working').count(), 0, 'no agent is waited on');
  await shot('5-message');

  await none.getByRole('button', { name: 'Invite someone with agents' }).click();
  const share = page.getByRole('dialog', { name: 'Share the Garden project' });
  await share.waitFor();
  await page.waitForTimeout(500);
  await shot('6-share');
  const start = share.getByRole('button', { name: /^(Share|Start sharing|Turn on sharing)/ });
  if (await start.count()) await start.first().click();
  const email = share.locator('input[type=email]').first();
  await email.waitFor();
  await email.fill('friend@example.com');
  await share.getByRole('button', { name: /^(Email invite|Invite|Send invite)/ }).first().click();
  await share.getByText('friend@example.com').first().waitFor();
  const role = share.locator('.share-role input:checked');
  assert.equal(await role.inputValue(), 'owner', 'Share starts on the role that can bring agents');
  await page.waitForTimeout(500);
  await shot('7-invited');
  await page.keyboard.press('Escape');
  await share.waitFor({ state: 'detached' });

  // Invite people from anywhere else starts on the usual role again.
  await page.locator('.side .people-row button.people-invite').click();
  await share.waitFor();
  assert.equal(await role.inputValue(), 'collaborator');
  await page.keyboard.press('Escape');
  await share.waitFor({ state: 'detached' });

  // Someone let in as an Admin brings an agent from their own Mac: this Mac still has none.
  await page.evaluate(() => window.__adminBrings('Garden', 'finch'));
  await page.locator('.owner-agents').getByText('finch').first().waitFor();
  await none.getByText("None of this project's agents run on this Mac.").waitFor();
  await shot('8-their-agent');

  await none.getByRole('button', { name: 'Bring your own agents' }).click();
  await shot('9-bring-agents');
  await setup.getByRole('button', { name: "Install what's missing", exact: true }).click();
  await setup.getByRole('button', { name: 'Sign in…', exact: true }).click();
  // The tools alone start nothing: not on leaving setup, nor on the load after.
  await setup.getByRole('button', { name: 'Skip', exact: true }).click();
  await page.waitForTimeout(1500);
  assert.equal(await none.count(), 1, 'nobody asked for agents yet');
  await none.getByRole('button', { name: 'Bring your own agents' }).click();
  await setup.getByText("Starting a project's agents tells Claude to trust its folder").waitFor();
  assert.equal(await setup.getByRole('radio', { checked: true }).count(), 1, 'asked how much they may do');
  const go = await setup.getByRole('button', { name: 'Start agents in Garden', exact: true }).boundingBox();
  assert.ok(go.y + go.height < 820, 'the button that starts agents shows without scrolling');
  await shot('9b-start-agents');
  await setup.getByRole('button', { name: 'Start agents in Garden', exact: true }).click();
  await page.locator('aside.panel ul.agents li').first().waitFor();
  assert.equal(await none.count(), 0, 'the project has its agents');
  await shot('10-with-agents');

  // A Mac that can run agents still offers a project without them.
  const other = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  await other.goto(`${process.env.YOKE_MOCK_URL}?calm&silent=1`);
  await other.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await other.locator('.app-bar h1').first().waitFor();
  await other.keyboard.press('Meta+KeyN');
  await other.locator('main input[name=name]').fill('Orchard');
  const pick = other.getByRole('checkbox', { name: 'Make it without agents' });
  assert.deepEqual([await pick.isChecked(), await pick.isDisabled()], [false, false]);
  await pick.check();
  await other.screenshot({ path: `${out}/12-choice.png` });
  await other.locator('main').getByRole('button', { name: 'Add project', exact: true }).click();
  await other.locator('.app-bar h1', { hasText: 'Orchard' }).waitFor();
  await other.locator('aside.panel .no-agents').waitFor();

  // An invited person there isn't told of a Concierge either.
  const invited = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  await invited.goto(`${process.env.YOKE_MOCK_URL}?mode=guest&access=owner&guestagentless=1`);
  const theirs = invited.locator('.vc-text');
  await theirs.waitFor();
  await invited.waitForFunction(() => /^Message (?!Concierge)[^—@]+$/.test(document.querySelector('.vc-text').dataset.placeholder));
  await invited.locator('.no-agents').getByText('No agents here yet. You can bring yours.').waitFor();
  assert.equal(await invited.getByText('No agents in swarm').count(), 0);
  await invited.screenshot({ path: `${out}/11-invited-person.png` });
  await invited.locator('.no-agents').getByRole('button', { name: 'Add your agents' }).click();
  await invited.getByRole('dialog').getByText('Add agents to Yoke').waitFor();
  assert.deepEqual(errors, []);
  console.log('PASS a project made, used and shared with no agents, which got them later');
} finally {
  await browser.close();
}
