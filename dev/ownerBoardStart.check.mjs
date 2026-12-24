import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const out = process.argv[2];
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  for (const access of ['owner', 'collaborator', 'viewer']) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    try {
      const page = await context.newPage();
      await page.goto(`${process.env.YOKE_MOCK_URL}?mode=guest&access=${access}&silent=1&update=none`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
      await page.locator('.board-view [data-bead="yoke-7k2.6"]').first().click();
      const start = page.locator('.drawer .start-task');
      await start.waitFor();
      if (access === 'owner') {
        await page.waitForFunction(() => document.querySelector('.drawer .start-task')?.disabled === false);
        await start.click();
        await page.locator('.board-toast', { hasText: 'Asked the Concierge to start task-7k2.6' }).waitFor();
        assert.equal(await start.isDisabled(), true);
        assert.equal(await start.textContent(), 'Start requested');
        assert.equal(await page.locator('[data-column="backlog"] [data-bead="yoke-7k2.6"]').count(), 1);
      } else assert.equal(await start.isDisabled(), true);
      // The drawer redraws as its reads land, which can replace the rows while the shot waits on them.
      const shot = () => page.locator('.drawer .arci-rows').screenshot({ path: `${out}/${access}.png`, animations: 'disabled' });
      await shot().catch(shot).catch(shot);
    } finally { await context.close(); }
  }
  console.log('PASS: Admin requests Start; Collaborator and Viewer remain read-only; no early In progress.');
} finally { await browser.close(); }
