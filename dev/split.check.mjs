// Headless check of the "Split agents across projects" dialog: the capacity line, a 79/10/9/2
// split whose text fits and whose names under the bar don't overlap, leave the bar or sit under
// a divider's tab, pull-bars reaching past the bar, and typing a share.
//   python3 scripts/check-ui.py -- node dev/split.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openProjectMenu } from './projectMenu.mjs';

// Screenshots go to OUT_DIR, or a new temporary folder: never into the checkout.
const out = process.argv[2] ?? (await mkdtemp(join(tmpdir(), 'split-check-')));
const csp = JSON.parse(await readFile('src-tauri/tauri.conf.json', 'utf8')).app.security.csp;
const project = (id, name) => ({ id, name, folder: `/Users/me/agents/${id}`, kitchen: { host: 'local', name: id } });
const projects = [project('yoke', 'Yoke'), project('drodio', 'DROdio'), project('arcanist', 'Arcanist'), project('sparkle', 'Sparkle')];
const shares = { yoke: 79, drodio: 10, arcanist: 9, sparkle: 2 };

const browser = await chromium.launch({ headless: true });
try {
  for (const width of [760, 1000, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 800 }, deviceScaleFactor: 2 });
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
    // From Board: at 760 px Chat's agents panel leaves the sidebar too narrow to show the shares.
    await page.getByRole('group', { name: 'Build views' }).getByRole('button', { name: /^Board/ }).click();
    await openProjectMenu(page);
    await page.locator('.alloc-badge').first().click();
    const dialog = page.locator('.dialog.alloc');
    await dialog.locator('.alloc-capacity', { hasText: '~18' }).waitFor();
    assert.equal(await dialog.locator('.alloc-capacity').textContent(), 'Your Mac can run ~18 agents at once');
    await page.evaluate(() => document.fonts.ready);
    const layout = await page.evaluate(() => {
      const box = (e) => e.getBoundingClientRect();
      const bar = box(document.querySelector('.alloc-bar'));
      // Text clipped by its segment, or a name wider than it was placed for.
      const spills = [...document.querySelectorAll('.alloc-seg, .alloc-name')].filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.textContent);
      const names = [...document.querySelectorAll('.alloc-name')].map((e) => ({ t: e.textContent, ...box(e).toJSON() }));
      const hit = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
      const overlaps = names.flatMap((a, i) => names.slice(i + 1).filter((b) => hit(a, b)).map((b) => `${a.t} / ${b.t}`));
      const outside = names.filter((n) => n.left < bar.left - 0.5 || n.right > bar.right + 0.5).map((n) => n.t);
      const tabs = [...document.querySelectorAll('.alloc-tab')].map(box);
      const tabHits = names.filter((n) => tabs.some((t) => hit(n, t))).map((n) => n.t);
      const pull = [...document.querySelectorAll('.alloc-divider')].map((d) => {
        const s = getComputedStyle(d, '::after');
        return { above: -parseFloat(s.top), below: -parseFloat(s.bottom) };
      });
      // The widths placement assumes come from text at the weight it's drawn in.
      const weights = [...new Set([...document.querySelectorAll('.alloc-name, .alloc-seg')].map((e) => getComputedStyle(e).fontWeight))];
      return { spills, overlaps, outside, tabHits, names: names.map((n) => n.t), pull, weights };
    });
    await dialog.screenshot({ path: `${out}/split-${width}.png` });
    console.log(width, JSON.stringify(layout));
    assert.deepEqual(layout.spills, [], `${width}: text spills its box`);
    assert.deepEqual(layout.overlaps, [], `${width}: names overlap`);
    assert.deepEqual(layout.outside, [], `${width}: a name leaves the bar's width`);
    assert.deepEqual(layout.tabHits, [], `${width}: a divider's tab covers a name`);
    assert.deepEqual(layout.weights, ['600'], `${width}: names and segments drawn at the weight their widths assume`);
    assert.ok(layout.names.includes('Sparkle 2% (0 agents)'), `${width}: the 2% slice is labelled under the bar`);
    assert.ok(layout.pull.length === 3 && layout.pull.every((p) => p.above > 0 && p.below > 0), `${width}: pull-bars reach above and below`);
    // Clicking a percent types a share in its place.
    await dialog.getByRole('button', { name: 'Yoke: 79%. Type a share' }).click();
    await dialog.locator('.alloc-edit').fill('50');
    await dialog.locator('.alloc-edit').press('Enter');
    await dialog.getByRole('button', { name: 'Yoke: 50%. Type a share' }).waitFor();
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('split check passed');
} finally {
  await browser.close();
}
