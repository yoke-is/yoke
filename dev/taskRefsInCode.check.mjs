// Headless check: a task or epic alone in backticks shows as its pill in a reply, and opens it;
// commands, code blocks and unknown ids stay code.
//   python3 scripts/check-ui.py --base origin/main -- node dev/taskRefsInCode.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  for (const [who, query] of [['host', ''], ['guest', '&mode=guest']]) {
    await page.goto(`${process.env.YOKE_MOCK_URL}?taskrefs&nopush&silent&update=none${query}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.thread .thread-bar[data-thread="01TASKREFS"]').click();
    const reply = page.locator('.thread-panel [data-msg="01TASKREFS#0"]');
    await reply.waitFor();
    await page.waitForTimeout(2500);
    await reply.scrollIntoViewIfNeeded();
    await page.locator('.thread-panel').screenshot({ path: `${out}/${tag}-${who}.png` });
    const pills = await reply.locator('.bead-pill').evaluateAll((ps) => ps.map((p) => p.textContent.replace(/\s+/g, ' ').trim()));
    console.log(who, JSON.stringify(pills));
    assert.deepEqual(pills.map((p) => p.split(' ')[0]), ['task-7k2.4', 'epic-7k2', 'task-7k2.6', 'task-7k2.5']);
    assert.match(pills[0], /P\d S$/);
    assert.deepEqual(await reply.locator('code').allTextContents(), ['bd show yoke-7k2.4', 'task-nope', 'bd show yoke-7k2.4']);
    assert.match(await reply.locator('.reply-body').ariaSnapshot(), /button "task-7k2\.4 · Open task details · [^"]*Size S/);
    await reply.locator('.bead-pill .pill-open').first().click();
    const details = page.getByRole('complementary', { name: 'Task details' });
    await details.waitFor();
    assert.equal(await details.locator('.task-panel-content').getAttribute('data-scroll-scope').then((v) => v.split(':').pop()), 'yoke-7k2.4');
    // Its Discussion shows the same reply, with the same pills.
    const talk = details.locator('.card-discussion');
    await talk.getByText('is next').waitFor();
    await page.screenshot({ path: `${out}/${tag}-${who}-opened.png` });
    const inPanel = await talk.locator('.bead-pill').evaluateAll((ps) => ps.map((p) => p.textContent.trim().split(/\s+/)[0]));
    assert.deepEqual(inPanel, ['task-7k2.4', 'epic-7k2', 'task-7k2.6', 'task-7k2.5']);
    assert.deepEqual(await talk.locator('code').allTextContents(), ['bd show yoke-7k2.4', 'task-nope', 'bd show yoke-7k2.4']);
  }
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
