// Headless check that an agent tool's optional tip is never a waiting-on-you card, and that a
// real prompt stays up through later reads and leaves a note when it closes on its own.
//   python3 scripts/check-ui.py --timeout 300 -- node dev/optionalPrompt.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
// The status lights read every agent's screen this often (statusLights.ts LIGHT_MS).
const READ_MS = 15_000;
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const waiting = page.locator('.agent-prompt h3', { hasText: 'waiting on you' });

  // The "Teach auto mode" tip, as the Concierge's screen showed it.
  await page.goto(`${process.env.YOKE_MOCK_URL}?prompt=offer`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('.agent-prompt').first().waitFor();
  await page.locator('.agent-prompt').first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/optional-tip-${tag}.png` });
  if (tag === 'after') {
    assert.equal(await waiting.count(), 0, 'a tip is not a waiting-on-you card');
    assert.equal(
      await page.locator('.agent-offer').textContent(),
      "AD's terminal shows an optional tip: \u201cTeach auto mode about your environment?\u201d Nothing is waiting on you, and it closes by itself.",
    );
    assert.equal(await page.locator('.agent-offer button').count(), 0, 'nothing to press');
  }

  // A real permission prompt: it stays through later reads, then closes in the terminal.
  await page.goto(`${process.env.YOKE_MOCK_URL}?prompt=1`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await waiting.first().waitFor();
  assert.equal(await waiting.textContent(), 'AD is waiting on you');
  await page.waitForTimeout(2 * READ_MS + 1000);
  assert.equal(await waiting.count(), 1, 'still up after two more reads');
  await waiting.first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/real-prompt-persists-${tag}.png` });
  await page.evaluate(() => window.__promptLeaves());
  // Two reads in a row must miss it: one may have caught a redraw.
  await waiting.first().waitFor({ state: 'detached', timeout: 2 * READ_MS + 10_000 });
  const note = page.locator('.prompt-note');
  if (tag === 'after') {
    await note.waitFor();
    assert.equal(await note.textContent(), "AD's question closed without an answer from here: it was answered in its terminal, or is no longer needed.");
  }
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${out}/real-prompt-closed-${tag}.png` });
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
