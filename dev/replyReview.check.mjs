// Headless check: no message says whether it was reviewed, one an earlier version labelled
// included, in the chat, the agent log and the Inbox; a reply a reviewer edited then still shows
// the edit, marked Reviewed.
//   python3 scripts/check-ui.py [--base origin/main] -- node dev/replyReview.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { closeReplies, openReplies } from './threadFixture.mjs';

const out = process.argv[2] ?? mkdtempSync(join(tmpdir(), 'reply-review-'));
const tag = process.env.SHOT_TAG ?? 'after';
const HERE = '01SEEDLOCAL';
const now = Date.now();
const [ad, app, reviewer] = ['AD', 'app', 'reviewer'].map((name) => ({ name, project: HERE }));
const reply = (id, at, file, text) => ({ type: 'reply', id, at, file, seq: null, is_final: true, text });
const events = [
  { type: 'sent', id: '01ASK', at: now - 900_000, text: 'Are the launch notes ready?', to: HERE, label: 'Concierge' },
  reply('01ASK', now - 890_000, '01ASK.md', 'The launch notes are ready to share.'),
  { type: 'sent', id: '01OLD', at: now - 800_000, text: 'Is legal done?', to: HERE, label: 'Concierge' },
  reply('01OLD', now - 790_000, '01OLD.md', '_Shown before review._\n\nLegal has signed off.'),
  { type: 'sent', id: '01EDIT', at: now - 700_000, text: 'Can we publish?', to: HERE, label: 'Concierge' },
  reply('01EDIT', now - 690_000, '01EDIT.md', '_Shown before review._\n\nYes, publish now.'),
  reply('01EDIT', now - 680_000, 'review-h.md', '_Reviewer edit: the build is still running_\n\nPublish once the build passes.\n\n<!-- yoke:reviews 01EDIT.md -->'),
  { type: 'posted', id: 'review01', at: now - 600_000, file: 'review-x.md', text: '<!-- yoke:quiet -->\nUnreviewed: its reviewer is unavailable.\n\nReply check for msg-01OLDPOST.' },
  { type: 'posted', id: '01POST', at: now - 500_000, file: 'p.md', text: '_Unreviewed: its reviewer is unavailable._\n\n<!-- yoke:needs-answer -->\nMerge PR #955 now?' },
  { type: 'agent_chat', id: '01AC1', at: now - 400_000, from: app, to: reviewer, activity: 'ticket', is_final: true, text: 'Check yoke#952 at 4f1c2d9a0b7e, please.' },
  { type: 'agent_chat', id: '01AC2', at: now - 200_000, from: app, to: ad, is_final: true, text: '_Shown before review._\n\nBoth Macs pass with PR #955.' },
];
const labels = /Shown before review|Unreviewed/;
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(([id, ev]) => localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(ev)), [HERE, events]);
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });

  const thread = page.locator('.thread');
  await thread.getByText('Can we publish?').first().waitFor();
  let chat = await thread.innerText();
  // Each question's answer is in the thread beside the channel.
  for (const [i, [ask, answer]] of [['Are the launch notes ready?', 'The launch notes are ready to share.'], ['Is legal done?', 'Legal has signed off.'], ['Can we publish?', 'Publish once the build passes.']].entries()) {
    const panel = await openReplies(page, ask);
    await panel.getByText(answer).waitFor();
    chat += `\n${await panel.innerText()}`;
    await page.screenshot({ path: join(out, `${tag}-chat-${i + 1}.png`) });
    await closeReplies(page);
  }

  await page.getByRole('button', { name: 'Agent-to-agent chat log', exact: true }).first().click();
  const log = page.locator('.agent-chat-log');
  await log.locator('[data-msg="01AC2"]').waitFor();
  await page.locator('.side-panel').first().screenshot({ path: join(out, `${tag}-agent-log.png`) });
  const lines = await log.innerText();

  await page.getByRole('button', { name: /^Inbox\b/ }).first().click();
  const needs = page.locator('section[aria-label="Needs you"]');
  const row = needs.locator('.inbox-item', { hasText: 'Merge PR #955 now?' });
  await row.waitFor();
  await needs.screenshot({ path: join(out, `${tag}-inbox.png`) });
  const inbox = await row.innerText();
  // The time ends the row, on its text's line.
  const placed = await row.evaluate((el) => {
    const [r, t, a] = [el, el.querySelector('.inbox-text'), el.querySelector('.inbox-ago')].map((x) => x.getBoundingClientRect());
    return { sameLine: Math.abs(t.top - a.top) < 8, atEnd: r.right - a.right < 12 };
  });

  console.log(tag, JSON.stringify({ chat: labels.test(chat), log: labels.test(lines), inbox: labels.test(inbox), ...placed }));
  assert.match(chat, /Legal has signed off\./);
  assert.match(chat, /Publish once the build passes\./);
  assert.doesNotMatch(chat, /Yes, publish now\./);
  assert.match(chat, /Reviewed/);
  assert.doesNotMatch(chat, labels, 'the chat labels no message');
  assert.doesNotMatch(lines, labels, 'the agent log labels no line');
  assert.doesNotMatch(inbox, labels, 'the Inbox labels no row');
  assert.deepEqual(placed, { sameLine: true, atEnd: true });
  assert.deepEqual(errors, []);
  console.log(`No message carries a review label; an edited one says Reviewed: ${out}`);
} finally {
  await browser.close();
}
