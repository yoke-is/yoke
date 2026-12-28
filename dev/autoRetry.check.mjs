// Run with: python3 scripts/check-ui.py [--base origin/main] -- node dev/autoRetry.check.mjs OUT_DIR
// A message Yoke has asked again for on its own says, under that message, which retry it is on,
// and its wait counts from that retry. After a few it says there is no answer, beside the wait and Ask again.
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
    localStorage.setItem(`yoke-mock-thread-${project}`, JSON.stringify([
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
  await thread.locator('.asked-again').waitFor();
  const under = await page.locator('[data-msg="01AUTORETRY"]').evaluate((msg) => {
    const out = [];
    for (let at = msg.nextElementSibling; at && !at.hasAttribute('data-msg'); at = at.nextElementSibling) {
      if (at.classList.contains('working')) out.push(at.textContent);
      else for (const w of at.querySelectorAll('.working')) out.push(w.textContent);
    }
    return out;
  });
  console.log(`Under the message: ${JSON.stringify(under)}`);
  assert.match(under[0] ?? '', /^Retry 2 of 13 at /, `The message says which retry it is on: ${JSON.stringify(under)}`);
  assert.match(under[1] ?? '', /^Waiting for /, `Its wait counts from that retry: ${JSON.stringify(under)}`);
  const told = await thread.locator('.working.slow').innerText();
  console.log(`After five tries: ${JSON.stringify(told)}`);
  assert.match(told, /^AD hasn't answered\. Yoke has asked again 5 times, last at \d+:\d\d.*\.\s*Ask again$/);
  assert.equal(await thread.getByRole('button', { name: 'Ask again', exact: true }).isEnabled(), true, 'Ask again stays available');
  const title = await thread.locator('.asked-again').getAttribute('title');
  assert.match(title ?? '', /^Yoke asked again on its own: /);
  assert.equal(await thread.locator('[data-msg]').count(), 2, 'Retries add no second copy of a message');
  await thread.screenshot({ path: join(output, `auto-retry-${tag}.png`), animations: 'disabled' });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
