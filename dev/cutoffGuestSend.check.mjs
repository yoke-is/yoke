// Headless check: a guest cut off from the room (?mode=guest&cutoff) sends from the composer and
// gets the app's refusal.
//   python3 scripts/check-ui.py -- node dev/cutoffGuestSend.check.mjs OUT_DIR [chromium|webkit]
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const REFUSAL = "This project no longer lets your Yoke account in.";
const out = process.argv[2] ?? '.';
const kind = process.argv[3] ?? 'chromium';
const engine = kind === 'webkit' ? webkit : chromium;
const browser = await engine.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const url = new URL(process.env.YOKE_MOCK_URL);
  for (const [k, v] of [['mode', 'guest'], ['cutoff', '1'], ['silent', '1'], ['update', 'none']]) url.searchParams.set(k, v);
  await page.goto(url.href);
  await page.locator('html[data-mock-ready]').waitFor();
  const box = page.locator('.composer-wrap textarea').first();
  await box.waitFor();
  const text = `Cut-off send ${Date.now()}`;
  await box.fill(text);
  await box.press('Enter');
  // Exactly: the banner above the thread holds a longer sentence that starts the same way.
  await page.getByText(REFUSAL, { exact: true }).waitFor({ timeout: 5000 });
  await page.screenshot({ path: `${out}/${process.env.SHOT_TAG ?? 'after'}-${kind}-cutoff-send-refused.png` });
  console.log(`${kind}: refusal shown`);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
