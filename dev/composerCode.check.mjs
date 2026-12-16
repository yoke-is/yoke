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
// Headless Chromium hides scroll bars unless told not to.
const browser = await chromium.launch({ headless: true, ignoreDefaultArgs: ['--hide-scrollbars'] });
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2 });
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  const box = page.locator('.composer-wrap .vc-text').first();
  await box.waitFor();
  const shots = [
    ['short', 'Can you run `npm test -- composer` and tell me what fails?'],
    ['fence', 'Try this:\n```sh\nnpm ci\nnpm run test:affected\n```'],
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
  if (tag !== 'before') {
    // A Mac set to always show scroll bars takes their width off the box; the layer drawing its
    // words must wrap at the same width, or the caret drifts off them.
    await page.addStyleTag({ content: '::-webkit-scrollbar { width: 15px; } ::-webkit-scrollbar-thumb { background: #999; }' });
    await box.fill('Trace:\n```\n' + Array.from({ length: 30 }, (_, i) => `frame ${i} at handleRequest (server/routes/projects/index.ts:${100 + i}:17) and then some more words`).join('\n') + '\n```');
    const widths = await page.locator('.composer-wrap .vc-field').first().evaluate((f) => [f.querySelector('.vc-text').clientWidth, f.querySelector('.vc-ghost').clientWidth]);
    assert.equal(widths[0], widths[1], `box ${widths[0]}px wide, layer ${widths[1]}px`);
    console.log({ tag, scrollbarWidths: widths });
  }
} finally { await browser.close(); }
