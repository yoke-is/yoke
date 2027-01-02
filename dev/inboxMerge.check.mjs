// Headless check of the Inbox's merge approvals: the sidebar's Inbox row opens it, Review opens the approval card, as Review in the task's own drawer does, and an approval whose project was removed says so.
//   python3 scripts/check-ui.py --base origin/main -- node dev/inboxMerge.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const width of [1280, 760]) {
    const page = await browser.newPage({ viewport: { width, height: 860 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?needs=2&merge=49&signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(async () => {
      const app = await import('/src/app.ts');
      const project = app.state.projects.find((p) => p.id === app.state.selected);
      await app.call('bead_write', { id: project.id, bead: 'yoke-m1', write: { kind: 'comment', text: 'Unblock:\nThe blocker: Merging the voice composer is rated medium risk, at your approval threshold.\nProposed fix: Merge PR #49 once CI is green; a revert undoes it.\nWhat you can do: Approve merging PR #49.' } });
    });
    const shot = (n) => page.screenshot({ path: `${out}/merge-${width}-${n}-${tag}.png` });
    await page.locator('nav.side').getByRole('button', { name: /^Inbox/ }).click();
    await page.locator('.inbox .inbox-item').first().waitFor();
    await page.waitForTimeout(800);
    await shot('1-inbox');
    if (tag === 'before') { await page.close(); continue; }

    const asks = page.locator("section[aria-label='Merge approvals'] .merge-ask");
    assert.equal(await asks.count(), 1);
    assert.match(await asks.innerText(), /yoke-is\/yoke #49\s*· open[\s\S]*Land the voice composer[\s\S]*medium risk/);
    assert.equal(await page.locator("section[aria-label='Tasks that need you'] .inbox-item", { hasText: 'Land the voice composer' }).count(), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing overflows');

    await asks.first().getByRole('button', { name: /^Review/ }).click();
    const card = page.locator('.inbox-card');
    await card.getByRole('button', { name: 'Approve merge #49' }).waitFor();
    await shot('3-review');
    await page.keyboard.press('Escape');
    await card.waitFor({ state: 'detached' });

    // The task's drawer, over the Inbox and on the Board, has no Approve of its own.
    const drawer = page.locator('.drawer[data-card="yoke-m1"]');
    const review = async (n) => {
      assert.equal(await drawer.getByRole('button', { name: /^Approve/ }).count(), 0);
      await drawer.getByRole('button', { name: 'Review', exact: true }).waitFor();
      await shot(n);
      await drawer.getByRole('button', { name: 'Review', exact: true }).click();
      await card.getByRole('button', { name: 'Approve merge #49' }).click({ trial: true });
      await shot(`${n}-review`);
    };
    await asks.first().getByRole('button', { name: /^Land the voice composer/ }).click();
    await review('5-inbox-task');
    await card.getByRole('button', { name: 'Open on the Board' }).click();
    await page.locator('main.board').waitFor();
    await review('6-board-task');
    await page.keyboard.press('Escape');
    await card.waitFor({ state: 'detached' });

    // Its project is removed while the approval waits.
    await page.evaluate(async () => {
      const app = await import('/src/app.ts');
      const id = app.state.selected;
      await app.call('remove_project', { id });
      await app.loadProjects();
      app.setMode({ kind: 'inbox' });
    });
    const gone = page.locator('.merge-ask.unavailable');
    await gone.waitFor();
    assert.match(await gone.innerText(), /Project unavailable\s+yoke-is\/yoke #49/);
    assert.equal(await gone.getByRole('button', { name: /Approve|Review/ }).count(), 0);
    await page.waitForTimeout(400);
    await shot('4-project-unavailable');
    await gone.getByRole('button', { name: 'Mark handled' }).click();
    await gone.waitFor({ state: 'detached' });
    await page.locator('.inbox-handled-note').getByRole('button', { name: /^Undo/ }).click();
    await gone.getByRole('button', { name: 'View source' }).waitFor();
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('ok inbox merge approvals');
} finally { await browser.close(); }
