// Headless check of the "Split agents across projects" dialog: one line of capacity, labels
// that fit (a 2% slice's under the bar), the pull-bar dividers, and typing a share.
//   python3 scripts/check-ui.py -- node dev/split.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const projects = [
  { id: '01SEEDLOCAL', name: 'Yoke', folder: '/Users/me/agents/yoke', kitchen: { host: 'local', name: 'yoke' }, chief: 'AD' },
  { id: 'P-DRODIO', name: 'DROdio', folder: '/Users/me/agents/drodio', kitchen: { host: 'local', name: 'drodio' } },
  { id: 'P-ARCANIST', name: 'Arcanist', folder: '/Users/me/agents/arcanist', kitchen: { host: 'local', name: 'arcanist' } },
  { id: 'P-SPARKLE', name: 'Sparkle', folder: '/Users/me/agents/sparkle', kitchen: { host: 'local', name: 'sparkle' } },
];
const shares = { '01SEEDLOCAL': 79, 'P-DRODIO': 10, 'P-ARCANIST': 9, 'P-SPARKLE': 2 };

const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const width of [1000, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 800 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(([p, s]) => {
      if (sessionStorage.getItem('seeded')) return;
      sessionStorage.setItem('seeded', '1');
      localStorage.setItem('yoke-mock-projects', JSON.stringify(p));
      localStorage.setItem('yoke.allocation', JSON.stringify({ shares: s, agents: null }));
    }, [projects, shares]);
    await page.goto(process.env.YOKE_MOCK_URL);
    await page.locator('html[data-mock-ready]').waitFor();
    await page.locator('.alloc-badge').first().click();
    const dialog = page.locator('.dialog.alloc');
    await dialog.locator('.alloc-capacity', { hasText: '~51' }).waitFor();
    assert.equal(await dialog.locator('.alloc-capacity').textContent(), 'Your Mac can run ~51 agents at once');
    assert.equal(await dialog.textContent(), 'Split agents across projectsYour Mac can run ~51 agents at onceYoke79% (40 agents)DROdio10% (5 agents)Arcanist9% (5 agents)Sparkle2% (1 agent)');
    // Names are measured in the weight they're drawn in.
    assert.equal(await page.evaluate(() => {
      const m = Object.assign(document.createElement('span'), { className: 'alloc-measure alloc-name', textContent: 'x' });
      document.body.append(m);
      const w = getComputedStyle(m).fontWeight;
      m.remove();
      return w;
    }), await dialog.locator('.alloc-seg .alloc-name').first().evaluate((e) => getComputedStyle(e).fontWeight));
    // Every label's text fits its box, and labels under the bar don't overlap or leave it.
    const layout = await page.evaluate(() => {
      const bar = document.querySelector('.alloc-bar').getBoundingClientRect();
      const spills = [...document.querySelectorAll('.alloc-seg, .alloc-label, .alloc-name, .alloc-value')].filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.textContent);
      const under = [...document.querySelectorAll('.alloc-label')].map((e) => { const r = e.getBoundingClientRect(); return { t: e.textContent, l: r.left, r: r.right, top: r.top, b: r.bottom }; });
      const overlaps = under.flatMap((a, i) => under.slice(i + 1).filter((b) => a.l < b.r && b.l < a.r && a.top < b.b && b.top < a.b).map((b) => `${a.t} / ${b.t}`));
      const outside = under.filter((u) => u.l < bar.left - 0.5 || u.r > bar.right + 0.5).map((u) => u.t);
      const tabs = [...document.querySelectorAll('.alloc-tab')].map((t) => t.getBoundingClientRect());
      const tabHits = under.filter((u) => tabs.some((t) => u.l < t.right && t.left < u.r && u.top < t.bottom && t.top < u.b)).map((u) => u.t);
      const pull = document.querySelector('.alloc-pull').getBoundingClientRect();
      return { spills, overlaps, outside, tabHits, under: under.map((u) => u.t), pullAbove: bar.top - pull.top, pullBelow: pull.bottom - bar.bottom };
    });
    await dialog.screenshot({ path: `${out}/split-${width}.png` });
    console.log(width, JSON.stringify(layout));
    assert.deepEqual(layout.spills, [], `${width}: text spills its box`);
    assert.deepEqual(layout.overlaps, [], `${width}: labels overlap`);
    assert.deepEqual(layout.outside, [], `${width}: a label leaves the bar's width`);
    assert.deepEqual(layout.tabHits, [], `${width}: a divider's tab covers a label`);
    assert.ok(layout.under.includes('Sparkle2% (1 agent)'), `${width}: 2% slice labelled under the bar`);
    assert.ok(layout.pullAbove > 0 && layout.pullBelow > 0, `${width}: pull-bar reaches above and below`);
    // Clicking a percent types a share in its place.
    await dialog.getByRole('button', { name: 'Yoke: 79%. Type a share' }).click();
    const box = dialog.locator('.alloc-type');
    await box.fill('50');
    await dialog.screenshot({ path: `${out}/split-${width}-typing.png` });
    await box.press('Enter');
    await dialog.getByRole('button', { name: 'Yoke: 50%. Type a share' }).waitFor();
    await dialog.screenshot({ path: `${out}/split-${width}-typed.png` });
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('split check passed');
} finally {
  await browser.close();
}
