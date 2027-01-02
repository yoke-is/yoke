// Headless check that a waiting-on-you card says the agent's terminal asks it, and that a press
// arriving after the prompt changed or left closes it, with why as the card's detail.
//   python3 scripts/check-ui.py --base origin/main -- node dev/promptSource.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?prompt&calm`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const card = page.locator('.agent-prompt').first();
  await card.waitFor();
  await card.scrollIntoViewIfNeeded();
  await card.screenshot({ path: `${out}/prompt-card-${tag}.png` });
  console.log('card:', JSON.stringify(await card.innerText()));
  const source = await card.locator('.source').textContent({ timeout: 5000 }).catch(() => null);
  // The prompt leaves the agent's screen before the person's press reaches it.
  await page.evaluate(() => window.__promptLeaves());
  await card.locator('.options .btn').first().click();
  const closed = page.locator('.agent-prompt.closed');
  await closed.waitFor();
  await closed.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/prompt-late-${tag}.png` });
  assert.equal(source, "Asked on AD's terminal. Pick an answer here and Yoke presses it there.");
  assert.equal(await page.locator('.prompt-note').count(), 0, 'The chat has no line about the press');
  assert.equal(await closed.getAttribute('title'), "Nothing was pressed: AD's question had changed or left its screen before the answer reached it.");
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
