// Headless check: Chat, Catch up, People, Library and Memory sit indented under the current project's name in the
// open sidebar, and follow the project picked from the dropdown.
// Run by hand, as the other dev/*.check.mjs files are:
//   python3 scripts/check-ui.py -- node dev/projectSections.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  const side = page.locator('nav.side');
  const group = side.locator('.project-sections');
  await group.waitFor();
  const layout = () => page.evaluate(() => {
    const box = (el) => el.getBoundingClientRect();
    const sw = document.querySelector('nav.side .project-switch');
    const g = document.querySelector('nav.side .project-sections');
    const name = box(sw.querySelector('.name'));
    return {
      label: g.getAttribute('aria-label'),
      rows: [...g.querySelectorAll('button')].map((b) => b.textContent.trim()),
      gap: Math.round(box(g).top - box(sw).bottom),
      // Each page's icon starts under the project's name, not under its square.
      iconLefts: [...g.querySelectorAll('button')].map((b) => Math.round(box(b.querySelector('svg')).left)),
      nameLeft: Math.round(name.left),
      squareLeft: Math.round(box(sw.querySelector('.mono')).left),
    };
  });
  const first = await layout();
  console.log(first);
  assert.deepEqual(first.rows, ['Chat', 'Catch up', 'People', 'Library', 'Memory']);
  assert.ok(first.gap >= 0 && first.gap <= 12, `right under the project's name: ${first.gap}px`);
  assert.ok(first.iconLefts.every((x) => x > first.squareLeft + 8 && Math.abs(x - first.nameLeft) <= 6), 'indented under the name');
  await side.screenshot({ path: `${out}/project-sections-${tag}.png` });
  // Pick another project from the dropdown: the pages follow it.
  await side.locator('.project-switch').click();
  const other = side.locator('.project-menu .proj:not([aria-current="true"])').first();
  assert.ok(await other.count(), 'the mock lists another project');
  const otherName = (await other.locator('.name-text').textContent()).trim();
  await other.click();
  await page.waitForFunction((n) => document.querySelector('nav.side .project-sections')?.getAttribute('aria-label')?.startsWith(`${n}:`), otherName);
  const second = await layout();
  console.log(second);
  assert.equal(second.label, `${otherName}: Chat, Catch up, People, Library, Memory`);
  await side.screenshot({ path: `${out}/project-sections-switched-${tag}.png` });
  assert.deepEqual(errors, []);
  console.log('ok project sections');
} finally {
  await browser.close();
}
