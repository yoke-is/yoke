// Headless check: on a Mac just let in to someone's project, its Board says the tasks are loading until
// the host sends them, search and the Inbox still work, and the tasks then show by themselves.
//   python3 scripts/check-ui.py -- node dev/guestBoardLoading.check.mjs OUT_DIR    (ENGINE=webkit for WebKit)
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const engine = process.env.ENGINE === 'webkit' ? webkit : chromium;
const browser = await engine.launch({ headless: true, ...(process.env.CHROME_PATH && engine === chromium ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  await Promise.all(['light', 'dark'].map(async (colorScheme) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?joined&unsent`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(async () => {
      const app = await import('/src/app.ts');
      app.select('a'.repeat(32));
      app.setView('board');
    });
    const board = page.locator('.board-view');
    await board.waitFor();
    if (tag === '-before') {
      await board.locator('.lanes').waitFor();
      await page.screenshot({ path: `${out}/board-${colorScheme}${tag}.png` });
      return void (await context.close());
    }
    const state = board.locator('.board-state');
    await state.filter({ hasText: 'Loading tasks…' }).waitFor();
    assert.match(await state.innerText(), /hasn't sent its tasks to this Mac yet/);
    assert.equal(await board.locator('.lanes').count(), 0, 'no empty lanes');
    await page.screenshot({ path: `${out}/board-${colorScheme}${tag}.png` });

    // Search still lists the other projects' tasks, and says whose are missing.
    await page.keyboard.press('ControlOrMeta+k');
    const palette = page.getByRole('dialog').filter({ has: page.locator('#command-results') });
    await palette.getByText(/Tasks unavailable in/).waitFor();
    await palette.getByRole('combobox').or(palette.locator('input')).first().fill('board');
    await palette.locator('[aria-label="Tasks"] .command-option').first().waitFor();
    await page.keyboard.press('Escape');

    await page.evaluate(() => window.__sendTasks());
    await board.locator('.card').first().waitFor({ timeout: 10_000 });
    assert.equal(await state.count(), 0);
    await page.locator('nav.side').getByRole('button', { name: /^Inbox/ }).click();
    await page.locator('main.inbox').waitFor();
    assert.deepEqual(errors, []);
    await context.close();
  }));
  console.log('ok a joined project says its tasks are loading, then shows them');
} finally { await browser.close(); }
