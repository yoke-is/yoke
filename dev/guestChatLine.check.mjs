// Headless check: the one line between the chat and the Agents panel is drawn only beside the panel.
// In an invited person's narrow window (720 px or less) the panel sits over the chat, not beside it,
// so the prompt rail's line stays off the chat's right edge, solid to the bottom, and the panel doesn't
// reach left over the chat; a wide window puts the line on the edge, with the panel's shade reaching under it.
//   python3 scripts/check-ui.py -- node dev/guestChatLine.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const line = (page) => page.evaluate(() => {
  const rail = document.querySelector('.rail-line:not(.rail-answers)');
  const panel = document.querySelector('aside.panel');
  return { railRight: rail ? getComputedStyle(rail).right : null, railFade: rail ? getComputedStyle(rail).backgroundImage !== 'none' : null, panelMargin: getComputedStyle(panel).marginLeft };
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
    const narrow = results['guest-narrow'], wide = results['host-wide'];
    assert.notEqual(narrow.railRight, '0px', `the narrow guest chat draws the line on its edge: ${JSON.stringify(narrow)}`);
    assert.equal(narrow.panelMargin, '0px', `the panel reaches over the narrow guest chat: ${JSON.stringify(narrow)}`);
    assert.equal(narrow.railFade, false, `the narrow guest chat's line fades out, though no panel sits beside it: ${JSON.stringify(narrow)}`);
    assert.equal(wide.railFade, true, `a wide window's line doesn't fade out: ${JSON.stringify(wide)}`);
    assert.equal(wide.railRight, '0px', `a wide window doesn't put the line on the chat's edge: ${JSON.stringify(wide)}`);
    assert.ok(parseFloat(wide.panelMargin) < 0, `a wide window's panel doesn't reach under the line: ${JSON.stringify(wide)}`);
  }
  console.log('chat line:', results);
} finally {
  await browser.close();
}
