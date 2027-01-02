// Run with: python3 scripts/check-ui.py -- node dev/inboxBadge.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Start this check with check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });

const mockUrl = new URL(process.env.YOKE_MOCK_URL);
mockUrl.search = new URLSearchParams({ signedin: '1', silent: '1', update: 'none' });
// Not the project the mock opens on: looking at a project's chat marks it read.
const project = '01SEEDREMOTEREPO';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: 'light' });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(({ project }) => {
    // The task badge can arrive before the unread chat items.
    window.__slowHistory = 1000;
    const at = Date.now() - 120_000;
    localStorage.setItem(`yoke-mock-thread-${project}`, JSON.stringify([
      { type: 'sent', id: '01INBOXBADGE', at, text: 'Summarise the launch review.', to: project, label: 'AD' },
      { type: 'reply', id: '01INBOXBADGE', at: at + 1000, file: 'answer.md', seq: null, is_final: true, text: 'The launch review is summarised.' },
      { type: 'posted', id: '01INBOXASK', at: at + 2000, file: 'ask.md', text: '<!-- yoke:needs-answer -->\nShip the launch notes on Friday?' },
    ]));
    // Read up to before the reply, so the reply is new in the host's own thread.
    if (!sessionStorage.getItem('inbox-badge-seeded')) {
      localStorage.setItem('yoke.inbox.read', JSON.stringify({ host: { [project]: { k: 'sent|01INBOXBADGE', n: 0 } } }));
      sessionStorage.setItem('inbox-badge-seeded', '1');
    }
  }, { project });
  await page.goto(mockUrl.href);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const row = page.locator('nav.side > button', { hasText: 'Inbox' });
  const pill = row.locator('.inbox-badge');
  const look = () => pill.evaluate((el) => ({ unread: el.classList.contains('unread'), bg: getComputedStyle(el).backgroundColor, label: el.getAttribute('aria-label'), n: el.textContent }));
  const shot = async (name) => {
    const box = await page.locator('nav.side').boundingBox();
    await page.mouse.move(box.x + box.width + 200, 10);
    await page.screenshot({ path: join(output, name), clip: { x: box.x, y: box.y, width: box.width, height: 220 } });
  };

  await row.locator('.inbox-badge.unread').waitFor();
  const before = await look();
  assert.equal(before.unread, true, `Unread items make the pill red: ${JSON.stringify(before)}`);
  assert.equal(before.bg, 'rgb(166, 27, 27)');
  await shot('inbox-badge-unread.png');

  await row.click();
  await page.getByRole('button', { name: 'Mark all read', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('nav.side .inbox-badge.unread'));
  assert.equal(await pill.count(), 1, 'The question still waits on an answer after Mark all read');
  {
    const after = await look();
    assert.equal(after.bg, 'rgb(255, 255, 255)', `Seen items leave a white pill: ${JSON.stringify(after)}`);
    assert.match(after.label, /all seen$/);
    console.log(`After Mark all read: ${after.n} still waiting, all seen.`);
  }
  await shot('inbox-badge-seen.png');
  assert.deepEqual(errors, []);
  console.log(`Inbox badge: red with ${before.n} waiting (${before.label}), white once all seen.`);
} finally {
  await browser.close();
}
