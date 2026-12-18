// Headless check: Search is a magnifier with its ⌘K hint beside the logo at the top of the sidebar,
// open or folded, and ⌘K and the icon both open the command palette.
//   python3 scripts/check-ui.py [--base origin/main] -- node dev/searchIcon.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const side = page.locator('nav.side');
  await side.waitFor();
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${out}/${tag}-1-sidebar.png` });
  await side.screenshot({ path: `${out}/${tag}-2-sidebar-only.png` });
  if (tag !== 'before') await checks(page, side, errors);
} finally { await browser.close(); }

async function checks(page, side, errors) {
  const search = side.locator('.side-top').getByRole('button', { name: 'Search' });
  assert.equal(await search.count(), 1, 'Search sits in the top bar');
  assert.equal(await search.locator('kbd').textContent(), '⌘K');
  assert.equal(await side.locator('.command-launch').count(), 1, 'and nowhere else');
  const palette = page.getByRole('combobox', { name: 'Search commands' });
  await page.keyboard.press('Meta+k');
  await palette.waitFor();
  await page.keyboard.press('Escape');
  await palette.waitFor({ state: 'detached' });
  await search.click();
  await palette.waitFor();
  await page.screenshot({ path: `${out}/${tag}-3-palette-from-icon.png` });
  await page.keyboard.press('Escape');
  await side.locator('.side-toggle').click();
  await page.locator('nav.side.collapsed').waitFor();
  await page.waitForTimeout(300);
  await side.screenshot({ path: `${out}/${tag}-4-folded.png` });
  await side.locator('.side-top').getByRole('button', { name: 'Search' }).click();
  await palette.waitFor();
  await page.keyboard.press('Escape');
  await side.locator('.side-toggle').click();
  await page.locator('nav.side:not(.collapsed)').waitFor();
  // At the narrowest sidebar the top bar still fits: the hint goes, the logo gives way, nothing spills.
  const hint = side.locator('.command-launch kbd');
  const logo = side.locator('.lockup');
  for (const width of [232, 221, 220, 180, 160]) {
    await page.evaluate((w) => document.documentElement.style.setProperty('--side-w', `${w}px`), width);
    await page.waitForFunction((w) => Math.round(document.querySelector('nav.side').getBoundingClientRect().width) === w, width);
    // The hint shows down to a 221px sidebar and gives way below it, before the logo has to shrink.
    assert.equal(await hint.isVisible(), width >= 221, `the ⌘K hint at ${width}px`);
    // Whole means as wide as its picture is at the height it's drawn.
    const [drawn, whole] = await logo.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return [r.width, (r.height * el.naturalWidth) / el.naturalHeight];
    });
    if (width >= 221) assert.ok(Math.abs(drawn - whole) < 1, `the logo is whole at ${width}px (${drawn} of ${whole})`);
    const fit = await side.locator('.side-top').evaluate((top) => {
      const box = top.getBoundingClientRect();
      return [...top.querySelectorAll('.lockup, .command-launch, .side-toggle')].every((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.left >= box.left - 0.5 && r.right <= box.right + 0.5;
      });
    });
    assert.ok(fit, `the top bar fits a ${width}px sidebar`);
    await side.locator('.side-top').screenshot({ path: `${out}/after-5-top-${width}.png` });
  }
  await page.evaluate(() => document.documentElement.style.removeProperty('--side-w'));
  assert.deepEqual(errors, []);
  console.log('ok search icon');
}
