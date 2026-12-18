// Headless check: Project details opens the project's Audit log, newest first, and a guest
// is offered no Audit log.
//   python3 scripts/check-ui.py -- node dev/auditLog.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const open = async (query, details = true) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}${query}`);
    await page.locator('html[data-mock-ready]').waitFor();
    const prompt = page.locator('.update-prompt');
    if (await prompt.count()) await prompt.locator('button').first().click();
    const facts = page.locator('details.project-facts');
    if (!details) return { page, errors, facts };
    await facts.waitFor({ timeout: 15000 });
    if (!(await facts.evaluate((d) => d.open))) await facts.locator('summary').click();
    return { page, errors, facts };
  };

  for (const [query, shot] of [['', 'audit-log'], ['?audit=broken', 'audit-log-broken']]) {
    const { page, errors, facts } = await open(query);
    await facts.getByRole('button', { name: 'Open the audit log' }).click();
    const dialog = page.locator('.dialog .audit-log');
    await dialog.locator('.audit-row').first().waitFor({ timeout: 15000 });
    const rows = await dialog.locator('.audit-row').evaluateAll((els) => els.map((el) => el.textContent.replace(/\s+/g, ' ').trim()));
    console.log(shot, rows);
    assert.equal(rows.length, 6);
    assert.match(rows[0], /Approved automatically: dragon is on YOLO/);
    assert.match(rows[0], /Approved automatically: YOLO, turned on by DROdio/);
    assert.match(rows[1], /Denied by DROdio/);
    assert.match(rows[2], /Waiting for approval · Message 01MOCKM3/);
    assert.match(rows[3], /Approved by DROdio/);
    assert.match(rows[4], /By Megan · Agent dragon \(DROdio's agent\) · Accountable: DROdio/);
    assert.match(rows[4], /Waiting for approval · Message 01MOCKM2/);
    assert.match(rows[5], /No approval needed/);
    const alert = await dialog.locator('[role="alert"]').count();
    assert.equal(alert, query ? 1 : 0, 'only a broken log says so');
    await page.locator('.dialog').first().screenshot({ path: `${out}/${shot}.png` });
    assert.deepEqual(errors, []);
    await page.close();
  }

  // A guest's chat has no Project details; whatever it shows, it has no Audit log.
  const guest = await open('?mode=guest&relay=up', false);
  await guest.page.locator('main').first().waitFor({ timeout: 15000 });
  await guest.page.waitForTimeout(1000);
  assert.equal(await guest.page.getByRole('button', { name: 'Open the audit log' }).count(), 0, 'a guest has no Audit log row');
  assert.deepEqual(guest.errors, []);
  await guest.page.close();
  console.log('ok');
} finally {
  await browser.close();
}
