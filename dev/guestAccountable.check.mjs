// Headless look at a guest's task page: who is Accountable shows as the host sent it; a
// Collaborator can change it, a Viewer can't.
//   python3 scripts/check-ui.py -- node dev/guestAccountable.check.mjs OUT_DIR
// SHOTS_ONLY=1 takes the pictures without the checks (for a build from before the change).
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const check = !process.env.SHOTS_ONLY;
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const access of ['collaborator', 'viewer']) {
    for (const width of [760, 1440]) {
      const page = await browser.newPage({ viewport: { width, height: 900 }, deviceScaleFactor: 2 });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${process.env.YOKE_MOCK_URL}?mode=guest&relay=up&update=none${access === 'viewer' ? '&access=viewer' : ''}`);
      await page.locator('html[data-mock-ready]').waitFor();
      await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
      const card = page.locator('.board-view .card:not(.epic-card)').first();
      await card.waitFor({ timeout: 15000 });
      await card.click();
      await page.locator('.drawer .task-assignee').waitFor();
      const row = page.locator('.drawer .accountable-label');
      const chip = row.locator('.task-people-picker .arci-person');
      if (check) await chip.waitFor({ timeout: 10000 });
      else await page.waitForTimeout(1000);
      await page.screenshot({ path: `${out}/guest-${access}-${width}.png` });
      if (check) {
        assert.match(await chip.textContent(), /^Ana Lee\b/);
        const pick = row.getByRole('combobox', { name: 'Accountable', exact: true });
        if (access === 'viewer') {
          assert.equal(await pick.count(), 0);
        } else {
          await row.locator('.arci-remove').click();
          await pick.click();
          const options = row.getByRole('option');
          await options.last().waitFor();
          // The default to go back to, then each person.
          assert.deepEqual((await options.locator('.task-people-name').allTextContents()).slice(-2), ['Ana Lee', 'Sam']);
        }
        assert.deepEqual(errors, []);
      }
      await page.close();
    }
  }
  console.log(check ? 'guest accountable: OK' : 'guest accountable: pictures taken');
} finally {
  await browser.close();
}
