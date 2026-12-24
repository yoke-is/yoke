// Run with: python3 scripts/check-ui.py [--base origin/main] -- node dev/retriesRanOut.check.mjs OUT_DIR
// Once Yoke has stopped asking again about an unanswered message, a red mark on the chat's rail takes
// the reader to it from further down the thread, beside the line under it that says so.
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
    if (sessionStorage.getItem('ran-out-seeded')) return;
    sessionStorage.setItem('ran-out-seeded', '1');
    const now = Date.now();
    const min = 60_000;
    const events = [{ type: 'sent', id: '01RANOUT', at: now - 23 * 60 * min, text: 'Ship the login fix to staging.', to: project, label: 'AD' }];
    // Yoke's thirteen retries, the last 11 minutes ago.
    for (let retry = 1; retry <= 13; retry++) events.push({ type: 'asked_again', id: '01RANOUT', at: now - (24 - retry) * min, resent: false, ticket: `t${retry}`, retry, author: { role: 'notice', name: 'Yoke' } });
    // Enough answered messages after it that it scrolls out of view.
    for (let i = 0; i < 24; i++) {
      const id = `01FILLER${String(i).padStart(2, '0')}`;
      events.push({ type: 'sent', id, at: now - (60 - i) * min, text: `Question ${i}: what changed in the build?`, to: project, label: 'AD' });
      events.push({ type: 'reply', id, at: now - (60 - i) * min + 5000, file: `${id}.md`, seq: null, is_final: true, text: `Answer ${i}: nothing that matters here.` });
    }
    localStorage.setItem(`yoke-mock-thread-${project}`, JSON.stringify(events));
  }, { project });
  await page.goto(mockUrl.href);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const thread = page.locator('.thread');
  const message = page.locator('[data-msg="01RANOUT"]');
  await message.waitFor({ state: 'attached' });

  const line = await message.evaluate((msg) => {
    for (let at = msg.nextElementSibling; at && !at.hasAttribute('data-msg'); at = at.nextElementSibling) {
      const slow = at.matches('.working.slow') ? at : at.querySelector('.working.slow');
      if (slow) return slow.textContent;
    }
    return null;
  });
  console.log(`Under the message: ${JSON.stringify(line)}`);
  assert.equal(line, 'AD hadn\'t answered when Yoke stopped asking. It asked again 13 times.Ask again');

  const mark = page.locator('.rail-answer.unanswered');
  assert.equal(await mark.count(), 1, 'One red mark for the message');
  assert.match(await mark.getAttribute('aria-label'), /^No answer when Yoke stopped asking, despite 13 retries: Ship the login fix to staging\./);
  const red = await mark.evaluate((el) => getComputedStyle(el, '::after').backgroundColor);
  console.log(`Mark colour: ${red}`);

  await thread.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await page.waitForTimeout(300);
  const inView = () => message.evaluate((msg) => {
    const t = msg.closest('.thread').getBoundingClientRect();
    const m = msg.getBoundingClientRect();
    return m.bottom > t.top && m.top < t.bottom;
  });
  assert.equal(await inView(), false, 'The message starts out of view');
  await page.screenshot({ path: join(output, `retries-ran-out-mark-${tag}.png`) });
  await mark.click();
  await page.waitForFunction(() => {
    const msg = document.querySelector('[data-msg="01RANOUT"]');
    const t = msg.closest('.thread').getBoundingClientRect();
    const m = msg.getBoundingClientRect();
    return m.bottom > t.top && m.top < t.bottom;
  }, null, { timeout: 5000 });
  assert.equal(await inView(), true, 'Clicking the mark scrolls to the message');
  await thread.screenshot({ path: join(output, `retries-ran-out-${tag}.png`), animations: 'disabled' });
  assert.deepEqual(errors, []);
  console.log('retries ran out: OK');
} finally {
  await browser.close();
}
