// Headless check: on a Mac just let in to someone's project, its Board says the tasks are loading until
// the host sends them, search and the Inbox still work, a shared link to a task waits for them, and the
// tasks then show by themselves.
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

    // Agents without tasks: the host may have none to send.
    await page.evaluate(() => window.__sendAgents());
    await state.filter({ hasText: 'No tasks have come yet.' }).filter({ hasText: 'ask the person who shared it' }).waitFor({ timeout: 15_000 });
    await page.screenshot({ path: `${out}/board-agents-only-${colorScheme}${tag}.png` });

    // A shared link opened now waits for the task, past a read that is refused.
    const missing = page.getByText("This item isn't available in the project.");
    const opened = await page.evaluate(async () => {
      const call = window.__TAURI_INTERNALS__.invoke;
      window.__refused = 0;
      window.__TAURI_INTERNALS__.invoke = (cmd, args, options) => call(cmd, args, options).catch((e) => {
        if (cmd === 'beads_list' && e.kind === 'not_ready') window.__refused += 1;
        throw e;
      });
      const { openSharedItem } = await import('/src/sharedItemNavigation.ts');
      return openSharedItem({ project: 'a'.repeat(32), kind: 'task', id: 'launch-1' });
    });
    assert.equal(opened, true, 'the link opens the project');
    await page.waitForFunction(() => window.__refused > 0);
    await page.waitForTimeout(500);
    assert.equal(await missing.count(), 0, "a task that hasn't come isn't called missing");

    await page.evaluate(() => window.__sendTasks());
    await board.locator('.drawer').filter({ hasText: 'Write the launch page' }).waitFor({ timeout: 10_000 });
    await board.locator('.card').first().waitFor();
    assert.equal(await state.count(), 0);
    assert.equal(await missing.count(), 0);
    await page.screenshot({ path: `${out}/board-shared-task-${colorScheme}${tag}.png` });
    await page.locator('nav.side').getByRole('button', { name: /^Inbox/ }).click();
    await page.locator('main.inbox').waitFor();
    assert.deepEqual(errors, []);
    await context.close();
  }));
  console.log('ok a joined project says its tasks are loading, then shows them');
} finally { await browser.close(); }
