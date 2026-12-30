// The message box's voice dot pulses while busy and while counting down to a send, and holds still
// with the Mac's Reduce motion on, its amber still showing the state.
//   python3 scripts/check-ui.py -- node dev/voicePulse.check.mjs
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const AMBER = 'rgb(255, 178, 0)';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const [reducedMotion, name] of [['no-preference', 'vc-pulse'], ['reduce', 'none']]) {
    for (const [tone, query, fill] of [['busy', 'model=0.4', 'boxShadow'], ['counting', 'at=4207', 'backgroundColor']]) {
      const page = await browser.newPage({ reducedMotion });
      await page.goto(new URL(`/dev/voice.html?${query}`, process.env.YOKE_MOCK_URL).href);
      await page.locator('.vc-modes button[data-mode="speak"]').click();
      const dot = await page.locator(`.vc-listen[data-tone="${tone}"] .vc-dot`).evaluate((el) => {
        const { animationName, opacity, boxShadow, backgroundColor } = getComputedStyle(el);
        return { animationName, opacity, boxShadow, backgroundColor, running: el.getAnimations().length };
      });
      console.log(reducedMotion, tone, JSON.stringify(dot));
      assert.equal(dot.animationName, name, `${tone}, ${reducedMotion}`);
      assert.equal(dot.running, name === 'none' ? 0 : 1);
      if (name === 'none') assert.equal(dot.opacity, '1');
      assert.ok(dot[fill].includes(AMBER), `${tone} is still amber`);
      await page.close();
    }
  }
  console.log('voice pulse check passed');
} finally {
  await browser.close();
}
