// Run: python3 scripts/check-ui.py -- node dev/replyReview.check.mjs
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const out = process.env.REVIEW_SHOTS ?? mkdtempSync(join(tmpdir(), 'reply-review-'));
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.evaluate(() => {
    const original = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = (cmd, args, options) => cmd === 'chat_outbox'
      ? Promise.resolve({ events: [], errors: [[args.id, 'Reply review: waiting for its reviewer']], full: false, cursor: 0 })
      : original(cmd, args, options);
  });
  await page.getByText('Reply review: waiting for its reviewer', { exact: true }).waitFor({ timeout: 30000 });
  const box = await page.getByText('Reply review: waiting for its reviewer', { exact: true }).boundingBox();
  assert(box && box.y >= 0 && box.y + box.height <= page.viewportSize().height, 'Held status must be visible without scrolling the history');
  const composer = await page.locator('.composer-wrap').boundingBox();
  assert(composer && box.y + box.height <= composer.y, 'Status sits above the composer');
  assert.equal(await page.getByText('Reply review: waiting for its reviewer', { exact: true }).evaluate(el => !!el.closest('.thread')), false);
  await page.screenshot({ path: join(out, 'reply-review-held.png') });
  console.log(`Visible held-review status: ${join(out, 'reply-review-held.png')}`);
} finally { await browser.close(); }
