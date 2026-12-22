// Headless check that the Memory map's edge labels overlap no title and no other label, and no
// connector crosses a title, at the window widths Yoke supports.
//   python3 scripts/check-ui.py -- node dev/memoryMapLabels.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const problems = [];
try {
  for (const width of [760, 900, 1000, 1200, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 860 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('nav.side button.add').filter({ hasText: /^Memory$/ }).click();
    await page.locator('.mem-view-switch button').filter({ hasText: 'Graph' }).click();
    await page.locator('.mem-project-tag').first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(500);
    const found = await page.evaluate(() => {
      const box = (el) => el.getBoundingClientRect();
      const hit = (a, b, pad = 1) => a.left < b.right - pad && b.left < a.right - pad && a.top < b.bottom - pad && b.top < a.bottom - pad;
      const titles = [...document.querySelectorAll('.mem-project-plex .mem-thought-select, .mem-project-plex .mem-plex-more')].map((el) => ({ name: el.textContent.trim(), r: box(el) }));
      const tags = [...document.querySelectorAll('.mem-project-tag')].map((el) => ({ name: el.textContent.trim(), r: box(el) }));
      const out = [];
      for (const t of tags) for (const n of titles) if (hit(t.r, n.r)) out.push(`label '${t.name}' covers '${n.name}'`);
      tags.forEach((t, i) => tags.slice(i + 1).forEach((u) => { if (hit(t.r, u.r)) out.push(`labels '${t.name}' and '${u.name}' overlap`); }));
      // Vertical runs of each connector: none may pass through a title.
      const svg = document.querySelector('.mem-project-lines');
      const base = svg.getBoundingClientRect();
      for (const path of svg.querySelectorAll('path')) {
        const m = /L ([\d.-]+) ([\d.-]+) Q ([\d.-]+) ([\d.-]+)/.exec(path.getAttribute('d'));
        const start = /^M [\d.-]+ ([\d.-]+) Q ([\d.-]+)/.exec(path.getAttribute('d'));
        if (!m || !start) continue;
        const x = base.x + Number(m[1]);
        const top = base.y + Number(m[2]), bottom = base.y + Number(start[1]);
        for (const n of titles) if (n.r.left + 1 < x && x < n.r.right - 1 && n.r.top < bottom && top < n.r.bottom) out.push(`a connector runs through '${n.name}'`);
      }
      return out;
    });
    await page.locator('.mem-map').screenshot({ path: `${out}/memory-map-${width}.png` });
    for (const f of found) problems.push(`${width}px: ${f}`);
    assert.deepEqual(errors, [], `${width}px page errors`);
    await page.close();
  }
} finally {
  await browser.close();
}
console.log(problems.length ? problems.join('\n') : 'ok');
assert.deepEqual(problems, []);
