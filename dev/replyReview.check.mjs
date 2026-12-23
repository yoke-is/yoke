// Run: python3 scripts/check-ui.py -- node dev/replyReview.check.mjs
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openReplies } from './threadFixture.mjs';
const out = process.env.REVIEW_SHOTS ?? mkdtempSync(join(tmpdir(), 'reply-review-'));
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  const replyText = 'The launch notes are ready to share.';
  await page.evaluate((text) => {
    const original = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args, options) => {
      const result = await original(cmd, args, options);
      if (cmd === 'chat_send' && result?.type === 'sent') {
        window.__reviewed = { thread: args.id, sent: result, record: original };
        await original('chat_record', { id: args.id, event: {
          type: 'reply', id: result.id, at: result.at + 1, file: `${result.id}.md`,
          seq: null, is_final: true, text: `_Shown before review._\n\n${text}`,
        } });
      }
      return result;
    };
  }, replyText);
  const composer = page.getByRole('textbox', { name: 'Message', exact: true });
  await composer.fill('Are the launch notes ready?');
  await composer.press('Enter');
  const panel = await openReplies(page, replyText);
  const message = panel.locator('.msg', { hasText: replyText });
  const badge = message.getByText('Shown before review', { exact: true });
  await badge.waitFor({ timeout: 15000 });
  assert.equal(await message.locator('.reply-body').innerText(), replyText);
  await page.screenshot({ path: join(out, 'reply-before-review.png') });
  console.log(`Reply and review badge are visible: ${join(out, 'reply-before-review.png')}`);
  const edited = 'The launch notes are drafted; legal still has to approve them.';
  await page.evaluate((text) => {
    const { thread, sent, record } = window.__reviewed;
    return record('chat_record', { id: thread, event: {
      type: 'reply', id: sent.id, at: sent.at + 2, file: 'review-check.md',
      seq: null, is_final: true, text: `_Reviewer edit: legal hasn't approved them yet_\n\n${text}\n\n<!-- yoke:reviews ${sent.id}.md -->`,
    } });
  }, edited);
  const reviewed = panel.locator('.msg', { hasText: edited });
  const pill = reviewed.getByText('Reviewed', { exact: true });
  await pill.waitFor({ timeout: 15000 });
  assert.equal(await reviewed.locator('.reply-body').innerText(), edited);
  assert.equal(await panel.locator('.msg', { hasText: replyText }).count(), 0);
  assert.equal(await pill.getAttribute('title'), `Reviewer’s note: legal hasn't approved them yet\n\nOriginal reply:\n${replyText}`);
  await reviewed.screenshot({ path: join(out, 'reply-reviewed.png') });
  console.log(`Reviewer's edit replaced the reply, marked Reviewed: ${join(out, 'reply-reviewed.png')}`);
} finally { await browser.close(); }
