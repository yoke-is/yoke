// python3 scripts/check-ui.py -- node dev/breadcrumbs.check.mjs OUT_DIR
// Opens every top-level screen, as the host and as an invited Owner, and checks its app bar:
// a project's own screens carry the project bar, every other screen the "Yoke › Page" breadcrumb.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Use check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });

const screens = {
  host: [
    ['chat', 'project', { view: 'chat' }],
    ['board', 'project', { view: 'board' }],
    ['deploy', 'project', { view: 'deploy' }],
    ['shipped', 'project', { view: 'shipped' }],
    ['library', 'Library', { view: 'library' }],
    ['memory', 'Memory', { view: 'memory' }],
    ['inbox', 'Inbox', { mode: 'inbox' }],
    ['people', 'People', { mode: 'people' }],
    ['settings', 'Settings', { mode: 'settings' }],
    ['add-project', 'Add project', { mode: 'add' }],
  ],
  guest: [
    ['chat', 'project', { view: 'chat' }],
    ['library', 'Library', { view: 'library' }],
    ['settings', 'Settings', { mode: 'settings' }],
    ['add-project', 'Add project', { mode: 'add' }],
  ],
};

const browser = await chromium.launch({ headless: true });
const results = [];
try {
  for (const [role, list] of Object.entries(screens)) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errors = [];
    page.on('pageerror', (error) => { if (!/beads\.local\.json.*access control/.test(error.message)) errors.push(error.message); });
    const url = new URL(process.env.YOKE_MOCK_URL);
    url.search = role === 'host' ? '?signedin=1&silent=1&update=none' : '?signedin=1&silent=1&update=none&mode=guest&access=owner';
    await page.goto(url.href);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    for (const [name, expected, go] of list) {
      await page.evaluate(async (go) => {
        const app = await import('/src/app.ts');
        app.setMode({ kind: 'view' });
        if (go.view) app.setView(go.view);
        if (go.mode) app.setMode({ kind: go.mode });
      }, go);
      const bar = page.locator('header.app-bar').first();
      await bar.waitFor();
      await page.waitForTimeout(150);
      const seen = await bar.evaluate((el) => {
        const crumb = el.querySelector('.page-breadcrumb');
        if (crumb) return crumb.querySelector('[aria-current="page"]')?.textContent ?? 'breadcrumb without a page';
        return el.querySelector('.view-toggle') ? 'project' : `no breadcrumb: ${el.textContent.trim().slice(0, 40)}`;
      });
      await page.screenshot({ path: join(output, `${role}-${name}.png`) });
      results.push({ role, screen: name, expected, seen });
    }
    assert.deepEqual(errors, [], `${role}: page errors`);
    await page.close();
  }
} finally {
  await browser.close();
}
for (const r of results) console.log(`${r.seen === r.expected ? 'PASS' : 'FAIL'} ${r.role} ${r.screen}: ${r.seen}`);
assert.ok(results.every((r) => r.seen === r.expected), 'Some screens lack their bar.');
console.log(`${results.length} screens checked.`);
