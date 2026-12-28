// Headless check of message reactions in the mock: an agent's reactions show, and the person adds one.
//   python3 scripts/check-ui.py -- node dev/reactions.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?reactions&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.locator('.thread .thread-bar[data-thread="01REACT"]').click();
  const panel = page.locator('.thread-panel');
  const sent = panel.locator('[data-msg="01REACT"]');
  const reply = panel.locator('[data-msg="01REACT#0"]');
  await reply.waitFor();
  await reply.scrollIntoViewIfNeeded();
  const chips = (m) => m.locator('.reaction-chip').evaluateAll((cs) => cs.map((c) => `${c.textContent}|${c.getAttribute('aria-pressed')}|${c.title}`));
  assert.deepEqual(await chips(sent), ['✅1|false|✅ from atlas']);
  assert.deepEqual(await chips(reply), ['👍2|true|👍 from atlas and You']);
  await page.screenshot({ path: `${out}/1-agent-reactions.png` });

  // Let the first polls' redraws finish, as a person would before opening a menu.
  await page.waitForTimeout(3000);
  await reply.hover();
  await reply.locator('.reaction-add > summary').click();
  await page.waitForTimeout(150);
  await page.screenshot({ path: `${out}/2-picker-open.png` });
  await reply.getByRole('button', { name: 'React 🎉' }).click();
  await page.locator('[data-msg="01REACT#0"] .reaction-chip', { hasText: '🎉' }).waitFor({ timeout: 8000 });
  assert.deepEqual(await chips(page.locator('[data-msg="01REACT#0"]')), ['👍2|true|👍 from atlas and You', '🎉1|true|🎉 from You']);
  await page.mouse.move(5, 5);
  await page.screenshot({ path: `${out}/3-added.png` });

  // Its chip takes it back.
  await page.locator('[data-msg="01REACT#0"] .reaction-chip', { hasText: '🎉' }).click();
  await page.waitForFunction(() => ![...document.querySelectorAll('[data-msg="01REACT#0"] .reaction-chip')].some((c) => c.textContent.includes('🎉')), null, { timeout: 8000 });
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
