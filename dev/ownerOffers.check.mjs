// Run with: python3 scripts/check-ui.py [--base origin/main] -- node dev/ownerOffers.check.mjs OUT_DIR
// An admitted Owner's own window lists the agents their Yoke offered to the project, under them:
// one waiting for the host's Approve and one in the project, each with Withdraw, and one the host
// removed, with Offer again. Withdraw waits for the host's Yoke before it says the agent is out (and keeps
// waiting while that Yoke is away), and Offer again, its undo, puts it back without asking anyone;
// only the one the host removed waits for the host's Approve.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Start this check with check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';
// The mock redraws the panel as its agents change, which can detach an element mid-shot.
const shot = async (locator, name) => {
  for (let i = 0; ; i++) {
    try {
      return await locator.screenshot({ path: join(output, `${name}-${tag}.png`), animations: 'disabled' });
    } catch (e) {
      if (i >= 4) throw e;
    }
  }
};

const urlWith = (myagents) => {
  const u = new URL(process.env.YOKE_MOCK_URL);
  u.search = new URLSearchParams({ mode: 'guest', access: 'owner', myagents, relay: 'up', silent: '1', update: 'none' });
  return u.href;
};
const WITHDRAWING = "Withdrawing it: waiting for the owner's Yoke to take it out";
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2, colorScheme: 'light' });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(urlWith('1'));
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });

  let group = page.locator('.owner-agents-group');
  await group.waitFor();
  const head = (await group.locator('.owner-agents-head.own .owner-name').innerText()).trim();
  console.log(`Own group: ${JSON.stringify(head)}`);
  assert.equal(head, 'Sam (you)');
  const rows = () => group.locator('.owner-offer');
  const text = async () => (await rows().allInnerTexts()).map((r) => r.replace(/\s+/g, ' ').trim());
  const shown = await text();
  console.log(`Rows: ${JSON.stringify(shown)}`);
  assert.deepEqual(shown, [
    "probe Withdraw In this project. Yoke can't see what it's doing yet.",
    "scout Withdraw Waiting for the owner's Approve",
    'ranger Offer again The owner removed it from this project',
  ]);
  await shot(group, 'owner-offers');
  await shot(rows().filter({ hasText: 'scout' }), 'owner-offer-waiting');
  await shot(rows().filter({ hasText: 'probe' }), 'owner-offer-approved');
  await shot(rows().filter({ hasText: 'ranger' }), 'owner-offer-removed');

  // Withdraw waits for the host's Yoke, with nothing to press, then says the agent is out.
  await rows().filter({ hasText: 'probe' }).locator('.owner-offer-withdraw').click();
  await rows().filter({ hasText: WITHDRAWING }).waitFor();
  assert.deepEqual((await text())[0], `probe ${WITHDRAWING}`);
  assert.equal(await rows().filter({ hasText: 'probe' }).locator('button').count(), 0, 'no button while the Withdraw waits');
  await shot(group, 'owner-offers-withdrawing');
  await rows().filter({ hasText: 'You withdrew it from this project' }).waitFor();
  assert.deepEqual(await text(), [
    "scout Withdraw Waiting for the owner's Approve",
    'probe Offer again You withdrew it from this project',
    'ranger Offer again The owner removed it from this project',
  ]);
  await shot(group, 'owner-offers-withdrawn');
  // Offer again, Withdraw's undo, puts it back at once; one the host removed waits for them.
  for (const [name, then] of [['probe', 'In this project.'], ['ranger', "Waiting for the owner's Approve"]]) {
    await rows().filter({ hasText: name }).locator('.owner-offer-again').click();
    await rows().filter({ hasText: name }).filter({ hasText: then }).waitFor();
  }

  // While the host's Yoke is away, the Withdraw keeps waiting: it never says the agent is out.
  await page.goto(urlWith('away'));
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  group = page.locator('.owner-agents-group');
  await rows().filter({ hasText: 'scout' }).locator('.owner-offer-withdraw').click();
  await rows().filter({ hasText: 'scout' }).filter({ hasText: WITHDRAWING }).waitFor();
  await page.waitForTimeout(2500);
  assert.deepEqual(await rows().filter({ hasText: 'scout' }).allInnerTexts().then((t) => t.map((r) => r.replace(/\s+/g, ' ').trim())), [`scout ${WITHDRAWING}`]);
  await shot(rows().filter({ hasText: 'scout' }), 'owner-offer-withdrawing-away');
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
