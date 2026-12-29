// Headless check: on a Mac with projects of its own that joined Launch as an Owner, an agent the
// Owner adds in Launch, which starts on the owner's Mac, isn't listed in this Mac's own projects.
//   python3 scripts/check-ui.py -- node dev/joinedOwnerHire.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import { agentRow } from './agentRow.mjs';
import assert from 'node:assert/strict';
import { openProjectMenu } from './projectMenu.mjs';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const url = new URL(process.env.YOKE_MOCK_URL);
  for (const [k, v] of [['joined', '1'], ['access', 'owner'], ['project', 'Launch'], ['signedin', '1'], ['relay', 'up'], ['silent', '1'], ['update', 'none']]) url.searchParams.set(k, v);
  await page.goto(url.href);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const side = page.getByRole('navigation', { name: 'Projects' });
  const open = async (name) => {
    await openProjectMenu(page);
    await side.locator('.proj', { has: page.locator('.name', { hasText: new RegExp(`^${name}$`) }) }).click();
    await page.locator('.app-bar h1', { hasText: name }).waitFor();
  };
  await openProjectMenu(page);
  const own = (await side.locator('.projects .name').allTextContents()).filter((n) => n !== 'Launch');
  assert.ok(own.length > 0, 'this Mac has projects of its own');
  await page.keyboard.press('Escape');

  await open('Launch');
  await page.locator('aside.panel .panel-add-agent').click();
  const dialog = page.locator('.dialog[aria-label="Connect your Claude Code or Codex subscription"]');
  // Their own Mac comes first; the host's is in a fold under it.
  const onHost = dialog.locator('details', { hasText: 'Add one on the Mac that runs Launch instead' });
  await onHost.locator('summary').click();
  await onHost.locator('button.type-tile', { hasText: 'Codex' }).click();
  await onHost.locator('input[name="cook"]').fill('helper');
  await onHost.locator('button[type="submit"]').click();
  const said = dialog.locator('.hire-status .notice');
  await said.waitFor({ timeout: 10000 });
  assert.match(await said.innerText(), /^Added helper on Marlow's Mac/);
  await page.screenshot({ path: `${out}/joined-hire-launch-${tag}.png` });
  await page.keyboard.press('Escape');
  const helperRow = agentRow(page, 'helper');

  for (const name of own) {
    await open(name);
    // The roster is read again on opening; give it the time a read takes before saying it's absent.
    await page.locator('aside.panel .agent').first().waitFor();
    await page.waitForTimeout(1500);
    assert.equal(await helperRow.count(), 0, `the agent added in Launch isn't listed in ${name}`);
  }
  await page.screenshot({ path: `${out}/joined-hire-own-${tag}.png` });
  // And it is listed where it was added, so the check above can't pass by losing it everywhere.
  await open('Launch');
  await helperRow.first().waitFor({ timeout: 10000 });
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
