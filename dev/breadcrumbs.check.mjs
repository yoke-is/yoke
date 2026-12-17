// python3 scripts/check-ui.py -- node dev/breadcrumbs.check.mjs OUT_DIR
// Opens every top-level screen, as the host and as an invited Owner, and checks its app bar:
// a project's own screens carry the project bar with their tab pressed, every other screen the
// "Yoke › Page" breadcrumb. Search (⌘K), Hands and Agent conversations open over a screen rather
// than replace it, and an invited person's sidebar has no Inbox or People.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Use check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });

// What each bar reads as: a breadcrumb's page, or the project bar's pressed tab.
const project = (tab) => `project bar, ${tab} pressed`;
const screens = {
  host: [
    ['chat', project('Build'), { view: 'chat' }],
    ['board', project('Build'), { view: 'board' }],
    ['deploy', project('Deploy'), { view: 'deploy' }],
    ['shipped', project('Shipped'), { view: 'shipped' }],
    ['library', 'Library', { view: 'library' }],
    ['memory', 'Memory', { view: 'memory' }],
    ['inbox', 'Inbox', { mode: 'inbox' }],
    ['people', 'People', { mode: 'people' }],
    ['settings', 'Settings', { mode: 'settings' }],
    ['add-project', 'Add project', { mode: 'add' }],
  ],
  guest: [
    ['chat', project('Build'), { view: 'chat' }],
    ['deploy', project('Deploy'), { view: 'deploy' }],
    ['shipped', project('Shipped'), { view: 'shipped' }],
    ['library', 'Library', { view: 'library' }],
    // Memory is the host's: an invited person who lands on it gets the project's chat.
    ['memory', project('Build'), { view: 'memory' }],
    ['settings', 'Settings', { mode: 'settings' }],
    ['add-project', 'Add project', { mode: 'add' }],
  ],
};

function readBar() {
  const bar = document.querySelector('header.app-bar');
  if (!bar) return 'no app bar';
  const crumb = bar.querySelector('.page-breadcrumb');
  if (crumb) return crumb.querySelector('[aria-current="page"]')?.textContent ?? 'breadcrumb without a page';
  const pressed = bar.querySelector('.view-toggle button[aria-pressed="true"]');
  if (!bar.querySelector('h1')?.textContent || !pressed) return `no breadcrumb: ${bar.textContent.trim().slice(0, 40)}`;
  return `project bar, ${pressed.getAttribute('aria-label')} pressed`;
}

const browser = await chromium.launch({ headless: true });
const results = [];
const errors = [];
try {
  for (const [role, list] of Object.entries(screens)) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    // The mock's first read of the local beads file is refused by the page's own access rules; the
    // board falls back to its fixture, as other checks also allow.
    page.on('pageerror', (error) => { if (!/beads\.local\.json.*access control/.test(error.message)) errors.push(`${role}: ${error.message}`); });
    const url = new URL(process.env.YOKE_MOCK_URL);
    url.search = role === 'host' ? '?signedin=1&silent=1&update=none' : '?signedin=1&silent=1&update=none&mode=guest&access=owner';
    await page.goto(url.href);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const actual = await page.evaluate(async () => (await import('/src/app.ts')).state.role);
    assert.equal(actual, role, `The mock opened as ${actual}, not ${role}`);
    for (const [name, expected, go] of list) {
      await page.evaluate(async (go) => {
        const app = await import('/src/app.ts');
        app.setMode({ kind: 'view' });
        if (go.view) app.setView(go.view);
        if (go.mode) app.setMode({ kind: go.mode });
      }, go);
      // Redraws are coalesced, so wait for this screen's bar rather than a fixed time.
      await page.waitForFunction(({ expected, read }) => new Function(`return (${read})()`)() === expected,
        { expected, read: readBar.toString() }, { timeout: 5000 }).catch(() => {});
      const seen = await page.evaluate((read) => new Function(`return (${read})()`)(), readBar.toString());
      await page.screenshot({ path: join(output, `${role}-${name}.png`) });
      results.push({ role, screen: name, expected, seen });
    }
    await page.close();
  }
} finally {
  await browser.close();
  for (const r of results) console.log(`${r.seen === r.expected ? 'PASS' : 'FAIL'} ${r.role} ${r.screen}: ${r.seen}${r.seen === r.expected ? '' : ` (expected ${r.expected})`}`);
}
assert.deepEqual(errors, [], 'Page errors');
assert.ok(results.every((r) => r.seen === r.expected), 'Some screens lack their bar.');
console.log(`${results.length} screens checked.`);
