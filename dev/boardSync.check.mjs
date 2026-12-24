// Run with: python3 scripts/check-ui.py -- node dev/boardSync.check.mjs OUT_DIR
// GitHub sync on the Board leaves a line beside its button saying when it ran and how it ended:
// what moved, or why it stopped (?syncfail).
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Start this check with check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';

const browser = await chromium.launch({ headless: true });
try {
  for (const [name, flags, expected, width = 1280] of [
    ['done', {}, /^\d{1,2}:\d{2}\s?[AP]M: Synced with GitHub: pulled 3 issues \(2 new, 1 updated\), pushed 4 issues\. 12 issues on this Board\.$/],
    ['stopped', { syncfail: '1' }, /^\d{1,2}:\d{2}\s?[AP]M: GitHub sync stopped: GitHub token not configured \(set github\.token\)$/],
    ['narrow', {}, /^\d{1,2}:\d{2}\s?[AP]M: Synced with GitHub: pulled 3 issues/, 760],
  ]) {
    const url = new URL(process.env.YOKE_MOCK_URL);
    url.search = new URLSearchParams({ silent: '1', update: 'none', ...flags });
    const context = await browser.newContext({ viewport: { width, height: 800 }, deviceScaleFactor: 2, colorScheme: 'light', locale: 'en-US' });
    await context.route('**/*', (route) =>
      new URL(route.request().url()).origin === url.origin ? route.continue() : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(url.href);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
    const bar = page.locator('.board-tracker');
    await bar.getByRole('button', { name: 'GitHub sync', exact: true }).click();
    await page.getByRole('dialog', { name: 'GitHub sync' }).getByRole('button', { name: 'Sync with GitHub', exact: true }).click();
    const line = bar.locator('.board-sync-outcome');
    // Shot first, so a run on main, which draws no line, still shows what the bar says.
    await line.waitFor().catch(() => {});
    for (let i = 0; i < 50 && !expected.test(await line.innerText().catch(() => '')); i++) await page.waitForTimeout(100);
    await bar.screenshot({ path: join(output, `board-sync-${name}${tag}.png`) });
    const text = await line.innerText({ timeout: 1000 });
    assert.match(text, expected, `${name}: the line beside the button`);
    assert.equal(await line.evaluate((el) => el.classList.contains('failed')), name === 'stopped', `${name}: shown as a failure`);
    const described = await bar.getByRole('button', { name: 'GitHub sync', exact: true }).getAttribute('aria-describedby');
    assert.equal(described, await line.getAttribute('id'), `${name}: the button is described by the line`);
    const overflows = await bar.evaluate((el) => el.scrollWidth > el.clientWidth);
    assert.equal(overflows, false, `${name}: the bar holds the line at ${width}px`);
    assert.deepEqual(errors, [], `${name}: page errors`);
    console.log(`${name}: ${text}`);
    await context.close();
  }
} finally {
  await browser.close();
}
