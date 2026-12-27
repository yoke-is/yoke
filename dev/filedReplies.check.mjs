// The thread's line ("1 reply") sits under "Filed as", lined up with it, and nothing but a blocked
// task's own pill says it is blocked. Mock: ?filed, whose first ask is under way and second is an
// epic with a blocked task.
// Usage: python3 scripts/check-ui.py -- node dev/filedReplies.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2];
for (const [name, engine] of Object.entries({ chromium, webkit })) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(`${process.env.YOKE_MOCK_URL}?filed`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const thread = page.locator('main.chat .thread');
    await thread.locator('.filed').nth(1).waitFor();
    if (out) await page.locator('main.chat').screenshot({ path: `${out}/filed-replies-${name}-${process.env.SHOT_TAG ?? 'after'}.png` });
    const seen = await thread.evaluate((el) => {
      const left = (n) => n.getBoundingClientRect().left;
      return {
        rows: [...el.querySelectorAll('.msg, .filed, .work-state, .thread-bar')].map((n) => (n.matches('.msg') ? 'message' : n.matches('.filed') ? 'filed' : n.matches('.work-state') ? n.textContent : 'replies')),
        bars: [...el.querySelectorAll('.thread-bar')].map((bar, i) => ({
          gap: Math.round(bar.getBoundingClientRect().top - bar.previousElementSibling.getBoundingClientRect().bottom),
          off: Math.round(left(bar.firstElementChild) - left(el.querySelectorAll('.filed')[i])),
        })),
      };
    });
    console.log(name, JSON.stringify(seen));
    assert.deepEqual(seen.rows, ['message', 'filed', 'Working: eng1', 'replies', 'message', 'filed', 'replies']);
    // 1 px is the bar's own border.
    assert.deepEqual(seen.bars, [{ gap: 4, off: 1 }, { gap: 4, off: 1 }]);
  } finally {
    await browser.close();
  }
}
