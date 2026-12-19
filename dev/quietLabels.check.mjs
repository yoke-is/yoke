// Headless check that the @ menu and Cmd-K drop labels their group heading already says: no
// "Project · @handle" or "Memory" detail, people by full name alone, a project's Mac only when
// it is another Mac.
//   python3 scripts/check-ui.py -- node dev/quietLabels.check.mjs OUT_DIR
// Add `--base origin/main` before the `--` for before shots.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { join } from 'node:path';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?members=3&photos&calm&silent&relay=up&library=demo`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const text = page.locator('.vc-box .vc-text');
  await text.waitFor();
  await page.waitForTimeout(1500);
  const shot = async (name) => { const path = join(out, `${tag}-${name}.png`); await page.screenshot({ path }); console.log('shot', path); };
  const rowsOf = (kind) => page.locator(`.mentions .mention-row[data-kind="${kind}"]`).allTextContents();
  const detailsOf = (kind) => page.locator(`.mentions .mention-row[data-kind="${kind}"] .mention-text span`).allTextContents();

  await text.click();
  await text.pressSequentially('@');
  await page.waitForTimeout(600);
  const people = await rowsOf('people');
  const peopleDetails = await detailsOf('people');
  console.log('people:', JSON.stringify(people));
  await shot('1-at-menu-people');
  await page.locator('.mentions').evaluate((e) => { e.scrollTop = e.scrollHeight; });
  await page.waitForTimeout(200);
  const memories = await rowsOf('memories');
  const projects = await rowsOf('projects');
  const details = [...peopleDetails, ...await detailsOf('memories'), ...await detailsOf('projects')];
  console.log('memories:', JSON.stringify(memories));
  console.log('projects:', JSON.stringify(projects));
  await shot('2-at-menu-memories-projects');
  await page.keyboard.press('Escape');

  await page.keyboard.press('Meta+k');
  const input = page.locator('.command-palette [role="combobox"]');
  await input.waitFor();
  await page.waitForTimeout(400);
  const palette = await page.locator('.command-palette [aria-label="Projects"] .command-option').evaluateAll((rows) => rows.map((r) => [r.querySelector('.command-option-label').textContent, r.querySelector('.command-option-detail').textContent]));
  console.log('palette projects:', JSON.stringify(palette));
  await shot('3-cmd-k');

  if (tag === 'after') {
    for (const d of details) assert.doesNotMatch(d, /person here|Memory|Project/, d);
    assert.ok(people.every((r) => !r.startsWith('@') || r.startsWith('@all')), 'people show their name, not their handle');
    for (const [, detail] of palette) assert.doesNotMatch(detail, /Project|This Mac/);
    assert.deepEqual(errors, []);
    console.log('OK');
  }
} finally {
  await browser.close();
}
