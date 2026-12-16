// Headless check: a task page shows Details, Description and Comments open, the Accountable and
// Responsible rows right under the title,
// and its risk as "High risk" among the details, with the host's definition as the tooltip.
//   python3 scripts/check-ui.py [--base origin/main] -- node dev/taskPage.check.mjs OUT_DIR
// The run against the base (SHOT_TAG=before) takes the pictures without the checks.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `${process.env.SHOT_TAG}-` : '';
const check = process.env.SHOT_TAG !== 'before';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const width of [760, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.setDefaultTimeout(90000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.getByText('Board', { exact: true }).first().click();
    const card = page.locator('.board-view .card', { hasText: 'Ask for microphone access' });
    await card.waitFor();
    await page.screenshot({ path: `${out}/${tag}board-${width}.png` });
    await card.locator('button.t').click();
    await page.locator('.drawer .title-edit').waitFor();
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${out}/${tag}task-${width}.png` });
    if (check) {
      const cardRisk = card.locator('.risk-pill');
      assert.equal(await cardRisk.textContent(), 'High risk');
      assert.match(await cardRisk.getAttribute('title'), /^High risk: Auth, API keys/);
      const drawer = page.locator('.drawer');
      assert.equal(await drawer.locator('details:not(.task-audit)').count(), 0, 'only the audit log collapses');
      const audit = drawer.locator('details.task-audit');
      assert.equal(await audit.evaluate((d) => d.open), false, 'audit log starts closed');
      assert.equal(await drawer.locator('[data-task-section]').last().getAttribute('data-task-section'), 'audit log');
      await audit.locator('summary').click();
      await audit.locator('.audit-list li').first().waitFor();
      assert.match(await audit.textContent(), /Mic prompt wired behind the Talk button/);
      await audit.locator('.audit-list li').last().scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${out}/${tag}audit-${width}.png` });
      const risk = drawer.locator('[data-task-section="details"] .risk-pill');
      assert.equal(await risk.textContent(), 'High risk');
      assert.match(await risk.getAttribute('title'), /^High risk: Auth, API keys/);
      const title = await drawer.locator('.title-edit').boundingBox();
      const row = await drawer.locator('.task-assignee').boundingBox();
      const gap = row.y - (title.y + title.height);
      assert.ok(gap >= 0 && gap <= 8, `assignee row ${gap}px under the title`);
      assert.deepEqual(errors, []);
    }
    await page.close();
  }
  console.log(check ? 'task page: OK' : 'task page: pictures taken');
} finally {
  await browser.close();
}
