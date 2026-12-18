// Headless check: an invited person's message to the project's lead isn't said to be queued
// behind the host's message to another agent.
//   python3 scripts/check-ui.py --base origin/main -- node dev/queuedBehind.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const url = new URL(process.env.YOKE_MOCK_URL);
  for (const [k, v] of [['mode', 'guest'], ['silent', '1'], ['update', 'none']]) url.searchParams.set(k, v);
  await page.goto(url.href);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('.composer-wrap .vc-text').first().waitFor();
  // DROdio's message to the app agent, still open; then Sam's own to the lead.
  await page.evaluate(async () => {
    const { chat } = await import('/src/chat.ts');
    const { state, render } = await import('/src/app.ts');
    const id = state.selected;
    const now = Date.now();
    const drodio = { id: '', name: 'DROdio', role: 'host' };
    const sam = { id: 'user_sam', name: 'Sam', role: 'guest' };
    chat.threads.set(id, [
      ...(chat.threads.get(id) ?? []),
      { type: 'sent', id: 'q-drodio', at: now - 75_000, text: 'Build the release notes', to: id, label: 'app', cook: 'app', author: drodio },
      { type: 'sent', id: 'q-sam', at: now - 30_000, text: 'Can you summarize what shipped today?', to: id, label: 'AD', author: sam },
    ]);
    render();
  });
  // The line under Sam's message, the thread's last.
  const line = page.locator('.working').last();
  await line.waitFor();
  const text = await line.textContent();
  await line.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/queued-behind-${tag}.png` });
  console.log(`${tag}: ${text}`);
  if (tag !== 'before') assert.ok(!text.includes('Queued behind'), `no blame for another agent's message: ${text}`);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
