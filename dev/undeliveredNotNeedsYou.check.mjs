// Headless check: Yoke's note that an agent's own request wasn't delivered isn't Needs you, even one
// saved marked before the upgrade, and an agent's question that is Needs you is addressed to the
// person and opens its card with the problem, the recommendation, Approve and Discuss.
//   scripts/slot.sh -- python3 scripts/check-ui.py --timeout 300 [--base origin/main] -- node dev/undeliveredNotNeedsYou.check.mjs OUT_DIR
// The run against the base (SHOT_TAG=before) takes the pictures without the checks.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const HERE = '01SEEDLOCAL';
const MARK = '<!-- yoke:needs-answer -->';
const now = Date.now();
const thread = [
  { type: 'agent_chat', id: '01UNDELIVERED', at: now - 300_000, from: { name: 'Dragon', project: HERE }, to: { name: 'AP', project: '01SEEDREMOTE' }, text: '@AP run the relay check', request_hash: 'h' },
  { type: 'agent_chat', id: 'not-delivered-01UNDELIVERED', at: now - 240_000, from: { name: 'Yoke', project: HERE }, to: { name: 'Dragon', project: HERE }, reply_to: '01UNDELIVERED', is_final: true, text: `${MARK}\nAgent message was not delivered. Check AP's live screen before submitting a new request. It was not resent automatically.` },
  { type: 'agent_chat', id: '01ASKSPERSON', at: now - 120_000, from: { name: 'AP', project: '01SEEDREMOTE' }, to: { name: 'AD', project: HERE }, text: `${MARK}\nThe relay change seals frames differently, so old clients can't read them. Shall I merge PR #955 now?\nRecommendation: merge it; every Mac already runs a client that reads both.` },
];

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript((t) => localStorage.setItem('yoke-mock-thread-01SEEDLOCAL', JSON.stringify(t)), thread);
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('.agent-needs-you').first().waitFor();
  await page.screenshot({ path: `${out}/undelivered-chat-${tag}.png` });
  if (tag === 'after') {
    const rows = await page.locator('main.chat .agent-needs-you').evaluateAll((all) => all.map((r) => r.dataset.msg));
    assert.deepEqual(rows, ['01ASKSPERSON'], 'only the question waits on the person');
    assert.match(await page.locator('main.chat .agent-needs-you .agent-chat-direction').innerText(), /^AP\s*→\s*you$/);
    await page.locator('main.chat button.agent-needs-card').click();
    const card = page.locator('.inbox-card');
    // The pull request it names is a pill, whose state arrives after the card opens.
    await card.locator('.pr-pill[data-state="open"]').waitFor();
    const text = await card.innerText();
    assert.match(text, /Shall I merge\s+PR #955\s+· open\s+now\?/);
    assert.match(text, /merge it; every Mac already runs a client that reads both/);
    for (const name of ['Approve', 'Discuss']) assert.equal(await card.getByRole('button', { name, exact: true }).count(), 1, name);
    await page.screenshot({ path: `${out}/undelivered-card-${tag}.png` });
  }
  assert.deepEqual(errors, []);
  console.log(`ok ${tag}`);
} finally {
  await browser.close();
}
