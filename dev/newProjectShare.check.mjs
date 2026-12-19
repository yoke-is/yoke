// Headless check that a project added after the split was set starts at 1% of agents, taken from
// the largest share, and that every other share stays as it was (88/5/4/3 becomes 87/5/4/3/1).
//   python3 scripts/check-ui.py --base origin/main -- node dev/newProjectShare.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Screenshots go to OUT_DIR, or a new temporary folder: never into the checkout.
const out = process.argv[2] ?? (await mkdtemp(join(tmpdir(), 'new-project-share-')));
const tag = process.env.SHOT_TAG ?? 'after';
const csp = JSON.parse(await readFile('src-tauri/tauri.conf.json', 'utf8')).app.security.csp;
const project = (id, name) => ({ id, name, folder: `/Users/me/agents/${id}`, kitchen: { host: 'local', name: id } });
const projects = [project('yoke', 'Yoke'), project('drodio', 'DROdio'), project('arcanist', 'Arcanist'), project('sparkle', 'Sparkle'), project('garden', 'Garden')];
// Saved before Garden was added.
const shares = { yoke: 88, drodio: 5, arcanist: 4, sparkle: 3 };

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/dev/mock.html*', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': csp } });
  });
  await page.addInitScript(([p, s]) => {
    localStorage.setItem('yoke-mock-projects', JSON.stringify(p));
    localStorage.setItem('yoke.allocation', JSON.stringify({ shares: s, agents: null }));
  }, [projects, shares]);
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&relay=up&one-mac`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  // The shares sit on the projects in the sidebar's dropdown.
  await page.locator('nav.side .project-switch').click();
  const badges = await page.locator('.alloc-badge').allTextContents();
  await page.locator('.alloc-badge').first().click();
  const dialog = page.locator('.dialog.alloc');
  await dialog.locator('.alloc-bar').waitFor();
  await page.evaluate(() => document.fonts.ready);
  await dialog.screenshot({ path: `${out}/new-project-share-${tag}.png` });
  const segments = await dialog.locator('.alloc-pct').allTextContents();
  console.log(tag, JSON.stringify({ badges, segments }));
  if (tag === 'after') {
    assert.deepEqual(badges, ['87%', '5%', '4%', '3%', '1%']);
    assert.deepEqual(segments, badges);
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
