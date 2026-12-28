// Headless check: an Inbox question and a blocked task each open a card saying what they need, why,
// and what's recommended, and leads with the one step it needs: Approve records the approval, and a
// task whose step is a review or a chat message leads there. Discuss is a link after them.
//   python3 scripts/check-ui.py -- node dev/inboxCard.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const names = (card) => card.locator('.inbox-card-actions button').allTextContents();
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
  assert.deepEqual(await names(card), ['Approve', 'Show in the chat', 'Discuss']);
  // The lead stands out; Discuss reads as a link.
  const looks = await card.locator('.inbox-card-actions button').evaluateAll((bs) => bs.map((b) => [getComputedStyle(b).backgroundColor, getComputedStyle(b).textDecorationLine]));
  assert.equal(looks[0][0], 'rgb(255, 178, 0)');
  assert.deepEqual(looks.slice(1), [['rgba(0, 0, 0, 0)', 'none'], ['rgba(0, 0, 0, 0)', 'underline']]);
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
    assert.match(text, /yoke-is\/yoke #49\s+· open/);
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
  await card.getByRole('button', { name: 'Open on the Board' }).click();
  await page.locator('.board-view').waitFor();

  // A task whose step is a review leads with the pull request, a link with its state in its words too.
  const openAsking = async (bead, note) => {
    await page.evaluate(async ([id, text]) => {
      const app = await import('/src/app.ts');
      const project = app.state.projects[0].id;
      await app.call('bead_write', { id: project, bead: id, write: { kind: 'status', status: 'blocked' } });
      await app.call('bead_write', { id: project, bead: id, write: { kind: 'comment', text } });
      app.setMode({ kind: 'inbox' });
      (await import('/src/components/inboxCard.ts')).openInboxCard({ kind: 'task', news: { project, id, title: 'Pick the layout' }, discuss: () => {} });
    }, [bead, note]);
    await card.getByText('What it needs from you').waitFor();
  };
  await openAsking('yoke-m1', 'Unblock: Review PR #49 and say which layout you want.');
  assert.deepEqual(await names(card), ['Open PR #49', 'Open on the Board', 'Discuss']);
  await card.locator('.pr-pill[data-state=open]').waitFor();
  await card.screenshot({ path: `${out}/inbox-card-review.png` });
  await page.keyboard.press('Escape');

  // While the merge is checked, the lead's place is as wide as the Approve that follows, and focus on
  // the Board's button stays there: neither a click nor Enter meant for it can approve the merge.
  await page.evaluate(() => {
    const ipc = window.__TAURI_INTERNALS__, invoke = ipc.invoke.bind(ipc);
    ipc.invoke = (cmd, args, options) => (cmd === 'pull_request' ? new Promise((r) => { window.__answer = () => r({ repo: 'yoke-is/yoke', url: '', state: 'open' }); }) : invoke(cmd, args, options));
  });
  await openAsking('yoke-m1', 'Unblock: Approve merging PR #90210.');
  const board = card.getByRole('button', { name: 'Open on the Board' });
  await card.getByText('checking on GitHub').waitFor();
  await page.waitForTimeout(200);
  await board.focus();
  const was = await board.boundingBox();
  await page.evaluate(() => window.__answer());
  const approve = card.getByRole('button', { name: 'Approve merge #90210' });
  await approve.waitFor();
  const now = await approve.boundingBox();
  assert.ok(now.x + now.width <= was.x, `Approve ends at ${now.x + now.width}, the Board's button began at ${was.x}`);
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Open on the Board');
  await page.keyboard.press('Escape');

  // One whose step is in a chat message goes straight to it, highlighted. `?filed` has that message.
  await page.goto(`${process.env.YOKE_MOCK_URL}?filed&merge=49&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const id = '01M9MAJBPEPKKS6V7RJBGMYF46';
  await openAsking('yoke-m1', `Unblock: Check the two shots in msg-${id}.`);
  assert.deepEqual(await names(card), ['Show in the chat', 'Open on the Board', 'Discuss']);
  await card.screenshot({ path: `${out}/inbox-card-message.png` });
  await card.getByRole('button', { name: 'Show in the chat' }).click();
  await card.waitFor({ state: 'detached' });
  await page.locator(`main.chat [data-msg="${id}"]`).first().waitFor();
  await page.screenshot({ path: `${out}/inbox-card-message-shown.png` });
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
