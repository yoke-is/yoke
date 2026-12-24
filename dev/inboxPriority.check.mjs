// Headless check that every Inbox row has a priority icon, rows sort P0 first, and the Inbox
// filters by priority and by project. Projects that need you have no priority, so a priority filter
// leaves them shown.
//   python3 scripts/check-ui.py -- node dev/inboxPriority.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const rank = (code) => ({ P0: 0, P1: 1, P2: 2, 'P–': 3, P3: 4, P4: 5 })[code];
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const width of [1280, 760]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?hands&needs=4`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('nav.side').waitFor();
    await page.locator('nav.side').getByRole('button', { name: /^Inbox/ }).click();
    const tasks = page.locator(".inbox section[aria-label='Tasks that need you']");
    await tasks.locator('.inbox-item').first().waitFor();
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${out}/${width}-1-inbox${tag}.png`, fullPage: true });
    if (tag === '-before') { await page.close(); continue; }
    const rows = page.locator('.inbox .inbox-item');
    const n = await rows.count();
    assert.ok(n > 0);
    for (let i = 0; i < n; i++) assert.equal(await rows.nth(i).locator('.inbox-prio').count(), 1, `row ${i} has a priority icon`);
    const codes = await tasks.locator('.inbox-prio').allTextContents();
    console.log(`${width}: tasks that need you ${codes.join(' ')}`);
    assert.deepEqual(codes.map(rank), [...codes.map(rank)].sort((a, b) => a - b), 'sorted P0 first');
    const top = codes[0];
    assert.ok(codes.some((c) => c !== top), 'the filter has a task to hide');
    const projects = page.locator(".inbox section[aria-label='Projects that need you'] .inbox-item");
    const needing = await projects.allTextContents();
    assert.ok(needing.length, 'the mock has a project that needs you');
    await page.locator('.inbox-filter-chip', { hasText: top === 'P–' ? 'None' : top }).click();
    await page.waitForTimeout(200);
    const only = await page.locator(".inbox section:not([aria-label='Projects that need you']) .inbox-item .inbox-prio").allTextContents();
    assert.ok(only.length && only.every((c) => c === top), `only ${top} rows: ${only}`);
    assert.deepEqual(await projects.allTextContents(), needing, 'a priority filter hides no project that needs you');
    await page.screenshot({ path: `${out}/${width}-2-filtered-${top}${tag}.png`, fullPage: true });
    await page.locator('.inbox-filter-chip', { hasText: top === 'P–' ? 'None' : top }).click();
    const options = await page.locator('.inbox-filter-project option').allTextContents();
    const project = options[1];
    await page.locator('.inbox-filter-project').selectOption({ label: project });
    await page.waitForTimeout(200);
    const names = await page.locator('.inbox .inbox-item .inbox-project').allTextContents();
    assert.ok(names.every((x) => x === project), `only ${project}: ${names}`);
    await page.screenshot({ path: `${out}/${width}-3-project-${tag || 'after'}.png`, fullPage: true });
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('ok inbox priority');
} finally { await browser.close(); }
