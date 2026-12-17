// Headless check: a guest's agents panel names each agent's task as the host's does.
//   python3 scripts/check-ui.py -- node dev/guestTasks.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const rows = async (query, shot) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}${query}`);
    await page.locator('html[data-mock-ready]').waitFor();
    const panel = page.locator('aside.panel');
    // Rows start closed; a task pill shows once its row is open.
    await panel.locator('.agent .caret').first().waitFor({ timeout: 15000 });
    // Opening one redraws the panel, so look for the next closed row each time.
    const closed = panel.locator('.agent .caret[aria-expanded="false"]');
    for (let i = 0; i < 20 && (await closed.count()); i++) await closed.first().click();
    assert.equal(await closed.count(), 0, 'every row opens');
    await panel.locator('.task-pill').first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(500);
    await panel.screenshot({ path: `${out}/${shot}.png` });
    const text = await panel.locator('ul.agents > *').evaluateAll((els) => els.map((el) => el.textContent.replace(/\s+/g, ' ').trim()));
    assert.deepEqual(errors, []);
    await page.close();
    return text;
  };
  const host = await rows('', 'host-agents');
  const viewer = await rows('?mode=guest&access=viewer&relay=up', 'viewer-agents');
  const collaborator = await rows('?mode=guest&relay=up', 'collaborator-agents');
  console.log('host:', host);
  console.log('viewer:', viewer);
  for (const guest of [viewer, collaborator]) {
    const app = guest.find((r) => r.startsWith('app'));
    assert.ok(app?.includes('task-7k2.4'), `app shows its task pill: ${app}`);
    assert.ok(app?.includes('Detect when speech starts and stops'), `app shows the task's title: ${app}`);
    assert.ok(!guest.join(' ').includes('424d9c61'), 'no ticket hashes');
    assert.ok(guest.find((r) => r.startsWith('ops'))?.includes('task-7k2.5'), 'ops shows its task pill');
    assert.ok(guest.find((r) => r.startsWith('mock'))?.includes('task-7k2.7'), 'mock shows its claimed task');
  }
  console.log('ok');
} finally {
  await browser.close();
}
