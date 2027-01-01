// Run with: python3 scripts/check-ui.py [--base origin/main] -- node dev/autoRetry.check.mjs OUT_DIR
// A message Yoke has asked again for on its own says, under that message, which retry it is on,
// and its wait counts from that retry. While Yoke goes on asking it says
// so, with no Ask again; once Yoke can't, it says there is no answer and offers it.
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
    localStorage.setItem('yoke-mock-still-asking', JSON.stringify(['01BUSY', '01NOANSWER', '01AUTORETRY']));
    localStorage.setItem(`yoke-mock-thread-${project}`, JSON.stringify([
      { type: 'posted', id: '01HELLO', at: Date.now() - 86_400_000, file: 'hello.md', text: 'Hello.', by_concierge: true },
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
  await page.waitForFunction(() => document.querySelectorAll('.asked-again').length === 3 && document.body.innerText.includes('Still trying: '));
  assert.equal(await page.locator('.working.slow').count(), 0);
  const under = await linesUnder('01AUTORETRY');
  console.log(`Under the message: ${JSON.stringify(under)}`);
  assert.match(under[0] ?? '', /^Retry 2 of 13 at /, `The message says which retry it is on: ${JSON.stringify(under)}`);
  assert.match(under[1] ?? '', /^Waiting for /, `Its wait counts from that retry: ${JSON.stringify(under)}`);
  const five = await linesUnder('01NOANSWER');
  const busy = await linesUnder('01BUSY');
  console.log(`After five tries: ${JSON.stringify(five)}\nBehind other work for 45 minutes: ${JSON.stringify(busy)}`);
  assert.match(five[0] ?? '', /^Still trying: retry 5 of 13 at /);
  assert.match(busy[0] ?? '', /^Still trying: retry 1 of 13 at /);
  for (const lines of [five, busy]) assert.match(lines[1] ?? '', /^Waiting for /);
  const ask = thread.getByRole('button', { name: 'Ask again', exact: true });
  assert.equal(await ask.count(), 0, 'Nothing to press while Yoke goes on asking');
  const title = await thread.locator('.asked-again').first().getAttribute('title');
  assert.match(title ?? '', /^Yoke asked again on its own: /);
  assert.equal(await thread.locator('[data-msg]:not([data-msg^="01HELLO"])').count(), 3, 'Retries add no second copy of a message');
  await thread.screenshot({ path: join(output, `auto-retry-${tag}.png`), animations: 'disabled' });
  await page.evaluate(() => localStorage.setItem('yoke-mock-at-prompt', JSON.stringify(['01BUSY'])));
  await page.waitForFunction(() => document.body.innerText.includes('who is stopped at a prompt'));
  console.log(`At a prompt: ${JSON.stringify(await linesUnder('01BUSY'))}`);
  assert.equal(await ask.count(), 0, 'Nothing to press that could decline the prompt');
  await thread.screenshot({ path: join(output, `auto-retry-prompt-${tag}.png`), animations: 'disabled' });
  await page.evaluate(() => { localStorage.setItem('yoke-mock-at-prompt', '[]'); localStorage.setItem('yoke-mock-at-work', JSON.stringify(['01BUSY'])); });
  await page.waitForFunction(() => document.querySelectorAll('.asked-again').length === 2);
  const working = await linesUnder('01BUSY');
  console.log(`At work on it: ${JSON.stringify(working)}`);
  assert.equal(working.length, 1, 'No count while its agent is on it');
  await thread.screenshot({ path: join(output, `auto-retry-at-work-${tag}.png`), animations: 'disabled' });
  await page.evaluate(() => { localStorage.setItem('yoke-mock-still-asking', '[]'); localStorage.setItem('yoke-mock-at-prompt', '[]'); });
  await page.waitForFunction(() => document.querySelectorAll('.working.slow').length === 2);
  const told = await thread.locator('.working.slow').allInnerTexts();
  console.log(`Once Yoke can't go on: ${JSON.stringify(told)}`);
  assert.match(told[0], /^No answer from AD after 10 minutes\.\s*Ask again$/);
  assert.match(told[1], /^AD hasn't answered\. Yoke has asked again 5 times, last at .*\.\s*Ask again$/);
  assert.equal(await ask.count(), 2, 'Ask again is offered once Yoke can’t go on');
  await thread.screenshot({ path: join(output, `auto-retry-stopped-${tag}.png`), animations: 'disabled' });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
