// python3 scripts/check-ui.py --base origin/main -- node dev/composerCode.check.mjs
// The chat box with code between backticks typed in it, one shot of a short span and one of long code that wraps.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
const out = process.env.COMPOSER_SHOTS ?? mkdtempSync(join(tmpdir(), 'composer-code-'));
const tag = process.env.SHOT_TAG ?? 'after';
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2 });
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  const box = page.locator('.composer-wrap .vc-text').first();
  await box.waitFor();
  const shots = [
    ['short', 'Can you run `npm test -- composer` and tell me what fails?'],
    ['long', 'Paste this: `const result = await fetchEverythingFromTheServer({ project, includeArchived: true, pageSize: 500 })` then rerun'],
  ];
  for (const [name, words] of shots) {
    await box.fill(words);
    await box.press('End');
    const path = join(out, `composer-code-${name}-${tag}.png`);
    await page.locator('.composer-wrap .vc-box').first().screenshot({ path });
    if (tag !== 'before') {
      assert.equal(await page.locator('.composer-wrap .vc-field').first().evaluate((f) => f.classList.contains('vc-coded')), true);
      const ghost = await page.locator('.composer-wrap .vc-ghost-draft').first().textContent();
      assert.equal(ghost, words);
      assert.equal(await box.inputValue(), words);
    }
    console.log({ tag, name, path });
  }
} finally { await browser.close(); }
