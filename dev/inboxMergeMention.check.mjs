// Headless check of the Inbox's approval card beside a merged or closed pull request: a request for more than a merge can be approved and says what was checked; one for nothing but a merge can't. Light and dark.
//   python3 scripts/check-ui.py --base origin/main -- node dev/inboxMergeMention.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
// The mock answers by number: #78 is merged, #50 closed.
const DEPLOY = 'Unblock:\nThe blocker: PR #78 had to merge before the new menu could go live, and now waits for a deploy.\nProposed fix: Deploy the bakery site from main; the last version can be put back in a minute.\nWhat you can do: Approve the deploy.';
const BOTH = 'Unblock:\nThe blocker: The new menu is ready.\nProposed fix: Put it live today.\nWhat you can do: Approve merging PR #78 and deploying the bakery site.';
const GETTING = BOTH.replace('merging PR #78 and deploying the bakery site', 'getting PR #78 merged and the bakery site deployed');
const THEN = 'Unblock: approve merging PR #78; a revert undoes it. Then deploy the bakery site.';
const CLOSED = BOTH.replace('#78', '#50');
const MERGE = 'Unblock:\nThe blocker: The old menu needs your approval.\nProposed fix: Merge PR #50; a revert undoes it.\nWhat you can do: Approve merging PR #50.';
const CASES = [
  ['deploy', DEPLOY, /#78 is already merged\. Yoke checked only that\./, 1],
  ['both', BOTH, /#78 is already merged\. Yoke checked only that\./, 1],
  ['getting', GETTING, /#78 is already merged\. Yoke checked only that\./, 1],
  ['then', THEN, /#78 is already merged\. Yoke checked only that\./, 1],
  ['closed', CLOSED, /#50 is already closed\. Yoke checked only that\./, 1],
  ['merge', MERGE, /#50\s*· closed, so there's nothing to merge/, 0],
];
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const wrong = [];
try {
  for (const colorScheme of ['light', 'dark'])
    for (const [name, note, says, approves] of CASES) {
      const page = await browser.newPage({ viewport: { width: 1000, height: 720 }, deviceScaleFactor: 2, colorScheme });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${process.env.YOKE_MOCK_URL}?needs=2&merge=49&signedin=1&silent=1&update=none`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      await page.evaluate(async (text) => {
        const app = await import('/src/app.ts');
        await app.call('bead_write', { id: app.state.selected, bead: 'yoke-m1', write: { kind: 'comment', text } });
      }, note);
      await page.locator('nav.side').getByRole('button', { name: /^Inbox/ }).click();
      await page.locator("section[aria-label='Merge approvals'] .merge-ask").first().getByRole('button', { name: /^Review/ }).click();
      const card = page.locator('.inbox-card');
      await card.getByText(/(·|already) (merged|closed)/).first().waitFor();
      await page.waitForTimeout(300);
      await card.screenshot({ path: `${out}/mention-${name}-${colorScheme}-${tag}.png` });
      // The pull request's link is a box of its own, which innerText sets apart from the words after it.
      const text = (await card.innerText()).replace(/\s+/g, ' ').replace(/ (?=[.,])/g, '');
      // Each card is looked at before any fails the check, so one run shows them all.
      if (!says.test(text)) wrong.push(`${name} ${colorScheme}: says "${text}"`);
      if (await card.getByRole('button', { name: 'Approve', exact: true }).count() !== approves) wrong.push(`${name} ${colorScheme}: ${approves ? 'no Approve' : 'an Approve'}`);
      if (await card.getByRole('button', { name: /^Approve merge/ }).count()) wrong.push(`${name} ${colorScheme}: Approve claims a merge`);
      assert.deepEqual(errors, []);
      await page.close();
    }
  assert.deepEqual(wrong, []);
  console.log('ok a mentioned pull request leaves Approve');
} finally { await browser.close(); }
