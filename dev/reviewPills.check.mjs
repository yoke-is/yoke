// Headless check: every agent message shows its review pill, in the agent log, a Needs-you line
// and the Inbox.
//   python3 scripts/check-ui.py --timeout 300 [--base origin/main] -- node dev/reviewPills.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const HERE = '01SEEDLOCAL';
const now = Date.now();
const [ad, app, reviewer] = ['AD', 'app', 'reviewer'].map((name) => ({ name, project: HERE }));
const ask = '<!-- yoke:needs-answer -->';
const events = [
  { type: 'posted', id: '01POST', at: now - 500_000, file: 'p.md', text: `_Shown before review._\n\n${ask}\nMerge PR #955 now?` },
  { type: 'agent_chat', id: '01AC1', at: now - 400_000, from: app, to: reviewer, activity: 'ticket', is_final: true, text: 'Review yoke#952 at 4f1c2d9a0b7e, please.' },
  { type: 'agent_chat', id: '01AC2', at: now - 300_000, from: reviewer, to: app, activity: 'report', is_final: true, text: 'PASS for yoke#952 at 4f1c2d9a0b7e.' },
  { type: 'agent_chat', id: '01AC3', at: now - 200_000, from: app, to: ad, is_final: true, text: '_Shown before review._\n\nBoth Macs pass with PR #955.' },
];
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(([id, ev]) => localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(ev)), [HERE, events]);
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const pills = (scope) => scope.locator('[data-msg]').evaluateAll((rows) =>
    Object.fromEntries(rows.map((row) => [row.dataset.msg, row.querySelector('.review-badge')?.textContent ?? null])));

  await page.getByRole('button', { name: 'Agent-to-agent chat log', exact: true }).first().click();
  const log = page.locator('.agent-chat-log');
  await log.locator('[data-msg="01AC3"]').waitFor();
  await page.locator('.side-panel').first().screenshot({ path: `${out}/${tag}-agent-log.png` });
  const shown = await pills(log);
  console.log(tag, 'log', JSON.stringify(shown));
  assert.deepEqual([shown['01AC1'], shown['01AC2'], shown['01AC3']], ['Unreviewed', 'Unreviewed', 'Shown before review'], 'every agent-to-agent line shows its pill');
  assert.equal(await log.locator('[data-msg="01AC1"] .review-badge').getAttribute('title'), "Messages between agents aren't reviewed.");

  await page.getByRole('button', { name: /^Inbox\b/ }).first().click();
  const row = page.locator('section[aria-label="Needs your answer"] .inbox-item', { hasText: 'Merge PR #955 now?' });
  await row.waitFor();
  await page.locator('section[aria-label="Needs your answer"]').screenshot({ path: `${out}/${tag}-inbox.png` });
  const inbox = await row.evaluate((el) => {
    const badge = el.querySelector('.review-badge'), text = el.querySelector('.inbox-text'), ago = el.querySelector('.inbox-ago');
    const [b, t, a] = [badge, text, ago].map((x) => x?.getBoundingClientRect());
    return { pill: badge?.textContent ?? null, order: Boolean(b && t.right <= b.left && b.right <= a.left), oneLine: Boolean(b && Math.abs(b.top - t.top) < 8) };
  });
  console.log(tag, 'inbox', JSON.stringify(inbox));
  assert.deepEqual(inbox, { pill: 'Shown before review', order: true, oneLine: true }, 'the Inbox row shows the pill between its text and its time');
  assert.deepEqual(errors, []);
  console.log('Review pills: agent log and Inbox verified.');
} finally {
  await browser.close();
}
