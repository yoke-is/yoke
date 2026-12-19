// Headless check: every agent's @mention draws as one pill, its runtime's icon and its name with no
// visible @: one of this project's agents, another Mac's Concierge and a lower-case name alike, in a
// sent message and in the composer.
//   python3 scripts/check-ui.py -- node dev/agentMentionPill.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  const box = page.locator('.vc-text');
  await box.waitFor();
  const words = 'please ask @app, @ap and @mock to check';
  await box.click();
  await page.keyboard.type(words);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Enter');
  const bubble = page.locator('.msg.me .bubble').filter({ hasText: 'to check' }).last();
  await bubble.waitFor();
  await page.waitForTimeout(500);
  const pills = await bubble.locator('.agent-pill').evaluateAll((els) => els.map((el) => {
    const at = el.querySelector('.mention-at');
    return { icon: el.querySelector('.kind')?.getAttribute('aria-label') ?? null, text: el.textContent, atWidth: at ? at.getBoundingClientRect().width : null };
  }));
  console.log({ pills });
  assert.deepEqual(pills.map((p) => [p.icon, p.text]), [['Claude Code', '@app'], ['Claude Code', '@AP'], ['Codex', '@mock']]);
  assert.ok(pills.every((p) => p.atWidth === 0), 'the @ takes no room');
  // The copy keeps each @mention.
  const copied = await bubble.evaluate((el) => {
    const r = document.createRange();
    r.selectNodeContents(el);
    getSelection().removeAllRanges();
    getSelection().addRange(r);
    return getSelection().toString();
  });
  console.log({ copied });
  assert.match(copied, /^please ask @app, @AP and @mock to check\s*$/);
  await page.evaluate(() => getSelection().removeAllRanges());
  await box.click();
  await page.keyboard.type('and @app, @ap and @mock again');
  await page.keyboard.press('Escape');
  const drafted = await page.locator('.vc-text .vc-mark.agent-mention').evaluateAll((els) => els.map((el) => [el.querySelector('.kind')?.getAttribute('aria-label') ?? null, el.textContent]));
  console.log({ drafted });
  assert.deepEqual(drafted, [['Claude Code', '@app'], ['Claude Code', '@ap'], ['Codex', '@mock']]);
  await page.locator('.chat').screenshot({ path: `${out}/agent-mention-pill${tag}.png` });
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
