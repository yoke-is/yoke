// Run with: python3 scripts/check-ui.py [--base origin/main] -- node dev/askAgain.check.mjs OUT_DIR
// Pressing Ask again on a message left unanswered past 10 minutes shows, under that same message,
// that it was asked again, and its wait starts over; no second copy of the message appears.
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
    if (sessionStorage.getItem('ask-again-seeded')) return;
    sessionStorage.setItem('ask-again-seeded', '1');
    localStorage.setItem(`yoke-mock-thread-${project}`, JSON.stringify([
      { type: 'posted', id: '01HELLO', at: Date.now() - 86_400_000, file: 'hello.md', text: 'Hello.', by_concierge: true },
      { type: 'sent', id: '01ASKAGAIN', at: Date.now() - 12 * 60_000, text: 'Ship the login fix to staging.', to: project, label: 'AD' },
    ]));
  }, { project });
  await page.goto(mockUrl.href);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const thread = page.locator('.thread');
  const again = thread.getByRole('button', { name: 'Ask again', exact: true });
  await again.waitFor();
  await thread.screenshot({ path: join(output, `ask-again-${tag}-before-press.png`), animations: 'disabled' });

  await again.click();
  const note = thread.locator('.asked-again', { hasText: /^Asked again at / });
  await note.waitFor({ timeout: 5_000 });
  const messages = await thread.locator('[data-msg]:not([data-msg^="01HELLO"])').count();
  assert.equal(messages, 1, `Ask again keeps one message in the thread, not ${messages}`);
  const under = await page.locator('[data-msg="01ASKAGAIN"]').evaluate((msg) => {
    const out = [];
    for (let at = msg.nextElementSibling; at && !at.hasAttribute('data-msg'); at = at.nextElementSibling) {
      if (at.classList.contains('working')) out.push(at.textContent);
      else for (const w of at.querySelectorAll('.working')) out.push(w.textContent);
    }
    return out;
  });
  assert.match(under[0] ?? '', /^Asked again at /, `The message says it was asked again: ${JSON.stringify(under)}`);
  assert.match(under[1] ?? '', /^Waiting for /, `Its wait starts over under it: ${JSON.stringify(under)}`);
  console.log(`Under the message: ${JSON.stringify(under)}`);
  await thread.screenshot({ path: join(output, `ask-again-${tag}-after-press.png`), animations: 'disabled' });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
