// Headless check: an Inbox question and a blocked task each open a card saying what they need, why,
// and what's recommended; Approve records the approval and Discuss opens a conversation in the card.
//   python3 scripts/check-ui.py -- node dev/inboxCard.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?asks&merge=49&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  // A blocked task the host is Accountable for, whose agent asks for approval in its Unblock note.
  await page.evaluate(async () => {
    const app = await import('/src/app.ts');
    const project = app.state.projects[0].id;
    // Held in Blocked, so the Inbox's sweep of the tasks keeps its news.
    await app.call('bead_write', { id: project, bead: 'yoke-m1', write: { kind: 'status', status: 'blocked' } });
    await app.call('bead_write', { id: project, bead: 'yoke-m1', write: { kind: 'comment', text: 'Unblock:\nThe blocker: Merging the voice composer is rated medium risk, at your approval threshold.\nProposed fix: Merge PR #49 once CI is green; a revert undoes it.\nWhat you can do: Approve merging PR #49.' } });
    localStorage.setItem('yoke.inbox.tasks', JSON.stringify([{ project, id: 'yoke-m1', title: 'Land the voice composer', to: 'blocked', why: 'accountable', at: Date.now() }]));
    app.setMode({ kind: 'inbox' });
  });

  const ask = page.locator("section[aria-label='Needs you'] .inbox-item").first();
  await ask.waitFor();
  await ask.click();
  const card = page.locator('.inbox-card');
  await card.waitFor();
  assert.match(await card.innerText(), /24 h or 7 days\?/);
  assert.match(await card.innerText(), /I recommend 24 h/);
  await card.screenshot({ path: `${out}/inbox-card-approval.png` });
  await card.getByRole('button', { name: 'Approve' }).click();
  await card.getByText('Approved. Sent to').waitFor();
  await card.screenshot({ path: `${out}/inbox-card-approval-approved.png` });
  await page.keyboard.press('Escape');
  await card.waitFor({ state: 'detached' });

  const task = page.locator("section[aria-label='Merge approvals'] .merge-ask").filter({ hasText: 'Land the voice composer' });
  await task.getByRole('button', { name: /^Review/ }).click();
  await card.getByText('What it needs from you').waitFor();
  const text = await card.innerText();
  assert.match(text, /Approve merging PR #49/);
  assert.match(text, /at your approval threshold/);
  assert.match(text, /Merge PR #49 once CI is green/);
  await card.screenshot({ path: `${out}/inbox-card-blocked-task${process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : ''}.png` });
  if (process.env.SHOT_TAG !== 'before') {
    // The card names the project with where its swarm runs, and the pull request as GitHub has it.
    assert.match(text, / on this Mac/);
    assert.match(text, /yoke-is\/yoke #49 · open/);
  }
  await card.getByRole('button', { name: 'Approve' }).click();
  await card.getByText('Approved. Posted on the task.').waitFor();
  const posted = await page.evaluate(async () => {
    const app = await import('/src/app.ts');
    const d = await app.call('bead_show', { id: app.state.projects[0].id, bead: 'yoke-m1' });
    return d.comments.map((c) => c.text);
  });
  assert.ok(posted.includes('Approved. Go ahead.'), posted.join(' | '));
  await card.screenshot({ path: `${out}/inbox-card-blocked-task-approved.png` });
  await card.getByRole('button', { name: 'Discuss' }).click();
  await card.locator('.card-chat textarea').waitFor();
  await card.getByRole('button', { name: 'Open on the Board' }).click();
  await page.locator('.board-view').waitFor();
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
