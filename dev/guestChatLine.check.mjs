// Headless check: the one line between the chat and the Agents panel is drawn only beside the panel.
// In an invited person's narrow window (720 px or less) the panel sits over the chat, not beside it,
// so the chat draws no line down its right edge; a wide window still draws it.
//   python3 scripts/check-ui.py -- node dev/guestChatLine.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const line = (page) => page.evaluate(() => {
  const chat = document.querySelector('main.chat');
  return chat ? getComputedStyle(chat).backgroundImage : null;
});
try {
  const results = {};
  for (const [name, width, query] of [['guest-narrow', 400, 'mode=guest&relay=up'], ['host-wide', 1280, '']]) {
    const page = await browser.newPage({ viewport: { width, height: 800 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?${query}&update=none&silent=1`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('main.chat').waitFor();
    await page.locator('aside.panel').waitFor({ state: 'attached' });
    if (name === 'guest-narrow') await page.locator('.window.compact-guest').waitFor();
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${out}/chat-line-${name}${tag}.png` });
    results[name] = await line(page);
    assert.deepEqual(errors, []);
    await page.close();
  }
  if (!process.env.SHOT_TAG || process.env.SHOT_TAG === 'after') {
    assert.equal(results['guest-narrow'], 'none', `the narrow guest chat draws no line: ${results['guest-narrow']}`);
    assert.match(results['host-wide'], /gradient/, 'a wide window still draws the line beside the panel');
  }
  console.log('chat line:', results);
} finally {
  await browser.close();
}
