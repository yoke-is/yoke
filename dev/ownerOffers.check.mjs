// Run with: python3 scripts/check-ui.py [--base origin/main] -- node dev/ownerOffers.check.mjs OUT_DIR
// An admitted Owner's own window lists the agents their Yoke offered to the project, under them:
// one waiting for the host's Approve, one approved, each with Withdraw; Withdraw takes one out and
// Offer again, its undo, asks the host again.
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

const mockUrl = new URL(process.env.YOKE_MOCK_URL);
mockUrl.search = new URLSearchParams({ mode: 'guest', access: 'owner', myagents: '1', relay: 'up', silent: '1', update: 'none' });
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
  const head = (await group.locator('.owner-agents-head.own .owner-name').innerText()).trim();
  console.log(`Own group: ${JSON.stringify(head)}`);
  assert.equal(head, 'Sam (you)');
  const rows = () => group.locator('.owner-offer');
  const text = async () => (await rows().allInnerTexts()).map((r) => r.replace(/\s+/g, ' ').trim());
  const shown = await text();
  console.log(`Rows: ${JSON.stringify(shown)}`);
  assert.deepEqual(shown, [
    "probe Withdraw In this project. Yoke can't see what it's doing yet.",
    "scout Withdraw Waiting for the host's Approve",
  ]);
  assert.equal(await rows().locator('.owner-offer-again').count(), 0, 'nothing to offer again while both are in or on their way');
  await shot(group, 'owner-offers');
  await shot(rows().filter({ hasText: 'scout' }), 'owner-offer-waiting');
  await shot(rows().filter({ hasText: 'probe' }), 'owner-offer-approved');

  // Withdraw takes the approved one out; Offer again, its undo, asks the host again.
  await rows().filter({ hasText: 'probe' }).locator('.owner-offer-withdraw').click();
  await rows().filter({ hasText: 'You withdrew it from this project' }).waitFor();
  assert.deepEqual(await text(), [
    "scout Withdraw Waiting for the host's Approve",
    'probe Offer again You withdrew it from this project',
  ]);
  await shot(group, 'owner-offers-withdrawn');
  await rows().filter({ hasText: 'probe' }).locator('.owner-offer-again').click();
  await rows().filter({ hasText: 'probe' }).filter({ hasText: "Waiting for the host's Approve" }).waitFor();
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
