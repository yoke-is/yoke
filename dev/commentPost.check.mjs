// Headless check: a comment posted from a task's panel shows on that task as soon as bd takes it,
// even when bd is slow to take it or reading the task back fails; one bd refuses keeps its draft,
// says why, and adds nothing.
//   python3 scripts/check-ui.py -- node dev/commentPost.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  const card = page.locator('.board-view .card:not(.epic-card)').first();
  await card.waitFor();
  await card.click();
  const box = page.locator('.drawer .comment-box textarea');
  await box.waitFor();
  const post = page.locator('.drawer .comment-box button.post');
  const shown = () => page.locator('.drawer .comment .text').allTextContents();

  // Slow: bd takes 1.5 s to take it, then every read of the task back fails.
  await page.evaluate(() => { window.__bdWriteMs = 1500; });
  await box.fill('Approved, go ahead.');
  await post.click();
  await page.locator('.drawer .comment-box button.post', { hasText: 'Posting…' }).waitFor();
  await page.screenshot({ path: `${out}/comment-posting${tag}.png` });
  await page.evaluate(() => { window.__bdFails = { kind: 'timeout', message: 'timed out: bd: timed out after 120s' }; });
  await page.locator('.drawer .comment-box button.post', { hasText: /^Post$/ }).waitFor({ timeout: 10000 });
  await page.waitForTimeout(500);
  const afterSlow = await shown();
  console.log('after a slow post whose read back failed', afterSlow);
  await page.locator('.drawer .comment-box').scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/comment-posted-slow${tag}.png` });
  assert.equal(afterSlow[0], 'Approved, go ahead.', 'the posted comment is on the task, newest first');
  assert.equal(await box.inputValue(), '', 'the box is cleared');

  // Failing: bd refuses it. The draft stays, a toast says why, and nothing is added.
  await page.evaluate(() => {
    delete window.__bdFails;
    window.__bdWriteMs = 0;
    window.__bdWriteFails = { kind: 'failed', message: 'bd comment: database is locked' };
  });
  await box.fill('Second thought.');
  await post.click();
  await page.locator('.drawer .comment-box button.post', { hasText: /^Post$/ }).waitFor({ timeout: 10000 });
  const toast = page.locator('.board-toast', { hasText: "Couldn't change" });
  await toast.waitFor({ timeout: 5000 });
  console.log('toast', await toast.textContent());
  assert.equal(await box.inputValue(), 'Second thought.', 'a refused comment keeps its draft');
  assert.ok(!(await shown()).includes('Second thought.'), 'a refused comment is not shown on the task');
  await page.screenshot({ path: `${out}/comment-refused${tag}.png` });
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
