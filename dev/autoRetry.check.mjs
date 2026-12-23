// Run with: python3 scripts/check-ui.py [--base origin/main] -- node dev/autoRetry.check.mjs OUT_DIR
// A message Yoke has asked again for on its own says, under that message, which retry it is on,
// and its wait counts from that retry. While Yoke goes on asking it says it is still trying, with no
// Ask again. That comes when the message is a day old, or when Yoke can't go on by itself.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Start this check with check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';

const mockUrl = new URL(process.env.YOKE_MOCK_URL);
mockUrl.search = new URLSearchParams({ signedin: '1', silent: '1', update: 'none' });
const project = '01SEEDLOCAL';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: 'light' });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(({ project }) => {
    if (sessionStorage.getItem('auto-retry-seeded')) return;
    sessionStorage.setItem('auto-retry-seeded', '1');
    const now = Date.now();
    localStorage.setItem('yoke-mock-still-asking', JSON.stringify(['01OLD', '01BUSY', '01NOANSWER', '01AUTORETRY']));
    localStorage.setItem(`yoke-mock-thread-${project}`, JSON.stringify([
      { type: 'sent', id: '01OLD', at: now - 24.1 * 3600_000, text: 'Did the invoices go out?', to: project, label: 'AD' },
      { type: 'asked_again', id: '01OLD', at: now - 1.4 * 3600_000, resent: false, ticket: 't6', retry: 13, author: { role: 'notice', name: 'Yoke' } },
      { type: 'sent', id: '01BUSY', at: now - 45 * 60_000, text: 'Is the backup done?', to: project, label: 'AD' },
      { type: 'asked_again', id: '01BUSY', at: now - 45 * 60_000 + 10_000, resent: false, ticket: 't5', retry: 1, author: { role: 'notice', name: 'Yoke' } },
      { type: 'sent', id: '01NOANSWER', at: now - 6 * 60_000, text: 'Is the login page live?', to: project, label: 'AD' },
      { type: 'asked_again', id: '01NOANSWER', at: now - 50_000, resent: false, ticket: 't4', retry: 5, author: { role: 'notice', name: 'Yoke' } },
      { type: 'sent', id: '01AUTORETRY', at: now - 3.5 * 60_000, text: 'Ship the login fix to staging.', to: project, label: 'AD' },
      { type: 'asked_again', id: '01AUTORETRY', at: now - 2.5 * 60_000, resent: true, ticket: 't2', retry: 1, author: { role: 'notice', name: 'Yoke' } },
      { type: 'asked_again', id: '01AUTORETRY', at: now - 30_000, resent: false, ticket: 't3', retry: 2, author: { role: 'notice', name: 'Yoke' } },
    ]));
  }, { project });
  await page.goto(mockUrl.href);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const thread = page.locator('.thread');
  const linesUnder = (id) => page.locator(`[data-msg="${id}"]`).evaluate((msg) => {
    const out = [];
    for (let at = msg.nextElementSibling; at && !at.hasAttribute('data-msg'); at = at.nextElementSibling) {
      if (at.classList.contains('working')) out.push(at.textContent);
      else for (const w of at.querySelectorAll('.working')) out.push(w.textContent);
    }
    return out;
  });
  await page.waitForFunction(() => document.querySelectorAll('.asked-again').length === 3 && document.querySelectorAll('.working.slow').length === 1);
  const under = await linesUnder('01AUTORETRY');
  console.log(`Under the message: ${JSON.stringify(under)}`);
  assert.match(under[0] ?? '', /^Still trying: retry 2 of 13 at /, `The message says which retry it is on: ${JSON.stringify(under)}`);
  assert.match(under[1] ?? '', /^Waiting for /, `Its wait counts from that retry: ${JSON.stringify(under)}`);
  const five = await linesUnder('01NOANSWER');
  const busy = await linesUnder('01BUSY');
  console.log(`After five tries: ${JSON.stringify(five)}\nBehind other work for 45 minutes: ${JSON.stringify(busy)}`);
  assert.match(five[0] ?? '', /^Still trying: retry 5 of 13 at /);
  assert.match(busy[0] ?? '', /^Still trying: retry 1 of 13 at /);
  for (const lines of [five, busy]) assert.match(lines[1] ?? '', /^Waiting for /);
  const ask = thread.getByRole('button', { name: 'Ask again', exact: true });
  const old = await linesUnder('01OLD');
  console.log(`A day old: ${JSON.stringify(old)}`);
  assert.deepEqual(old, ["AD hadn't answered when Yoke stopped asking. It asked again 13 times.Ask again"]);
  assert.equal(await ask.count(), 1, 'Only the message a day old has something to press');
  const title = await thread.locator('.asked-again').first().getAttribute('title');
  assert.match(title ?? '', /^Yoke asked again on its own: /);
  assert.equal(await thread.locator('[data-msg]').count(), 4, 'Retries add no second copy of a message');
  await thread.screenshot({ path: join(output, `auto-retry-${tag}.png`), animations: 'disabled' });
  await page.evaluate(() => localStorage.setItem('yoke-mock-still-asking', '[]'));
  await page.waitForFunction(() => document.querySelectorAll('.working.slow').length === 2);
  const told = await thread.locator('.working.slow').allInnerTexts();
  console.log(`Once Yoke can't go on: ${JSON.stringify(told)}`);
  assert.match(told[1], /^No answer from AD after 10 minutes\.\s*Ask again$/);
  assert.equal(await ask.count(), 2, 'Ask again is offered once Yoke can’t go on');
  await thread.screenshot({ path: join(output, `auto-retry-stopped-${tag}.png`), animations: 'disabled' });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
