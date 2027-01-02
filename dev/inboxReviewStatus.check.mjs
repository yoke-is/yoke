// Automatic checklist reads ask nothing of the person; known work remains visible on failure.
// Run with scripts/check-ui.py and an output directory as the last argument.
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const out = process.argv[2];
assert.ok(out, 'an output directory is required');
await mkdir(out, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';
const failures = [];
const browser = await chromium.launch({ headless: true });
try {
  for (const width of [1280, 760]) for (const colorScheme of ['light', 'dark']) for (const known of [false, true]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme });
    try {
      await page.goto(`${process.env.YOKE_MOCK_URL}?calm&silent${known ? '&hands' : ''}`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      await page.locator('nav.side').getByRole('button', { name: /^Inbox/ }).click();
      if (known) await page.locator('.inbox [data-hands-id]').first().waitFor();
      const reads = await page.evaluate(async () => {
        const original = window.__TAURI_INTERNALS__.invoke;
        const failed = { hands_list: 0, hands_refresh: 0 };
        window.__TAURI_INTERNALS__.invoke = (cmd, ...args) => {
          if (cmd in failed) { failed[cmd]++; return Promise.reject(new Error('checklist read offline')); }
          return original(cmd, ...args);
        };
        const { refreshHands } = await import('/src/components/hands.ts');
        for (let attempt = 0; attempt < 3; attempt++) {
          await new Promise(resolve => setTimeout(resolve, 25));
          await refreshHands(true);
        }
        return failed;
      });
      const rows = await page.locator('.inbox [data-hands-id]').count();
      const notices = await page.locator('.inbox .hands [role="status"]').allTextContents();
      await page.locator('.window').screenshot({ path: `${out}/${known ? 'known-work' : 'empty'}-${width}-${colorScheme}-${tag}.png` });
      assert.ok(reads.hands_list > 0 && reads.hands_refresh > 0, 'both automatic reads failed');
      assert.equal(rows, known ? 2 : 0, 'known checklist work stays on screen');
      assert.deepEqual(notices, [], 'background read failure creates no action notice');
      console.log(`ok ${width} ${colorScheme}: ${rows} checklist items, no background notice`);
    } catch (error) { failures.push(`${width} ${colorScheme} ${known ? 'known work' : 'empty'}: ${error.message}`); }
    finally { await page.close(); }
  }
  const fallback = JSON.parse(await readFile(new URL('../test-fixtures/hands-review-fallback.json', import.meta.url), 'utf8'));
  const page = await browser.newPage({ viewport: { width: 760, height: 900 }, colorScheme: 'dark' });
  try {
    await page.addInitScript(value => localStorage.setItem('yoke-mock-hands', JSON.stringify(value)), fallback);
    await page.goto(`${process.env.YOKE_MOCK_URL}?calm&silent`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('nav.side').getByRole('button', { name: /^Inbox/ }).click();
    const notice = page.locator('.inbox .hands [role="status"]');
    assert.equal(await notice.textContent(), fallback.problem);
    await page.locator('.inbox .hands .needs-toggle').click();
    assert.equal(await notice.isVisible(), true, 'a named human action remains visible when the section is closed');
    await page.locator('.window').screenshot({ path: `${out}/named-task-760-dark-${tag}.png` });
    console.log('ok named human-only task remains visible, including when its section is closed');
  } finally { await page.close(); }
} finally { await browser.close(); }
assert.deepEqual(failures, []);
