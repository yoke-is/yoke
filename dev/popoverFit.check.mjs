// Headless check that the chat popover a drag opens keeps its composer on screen: a selection near
// the foot of a desktop window, one that fills it, and the same on a phone-sized one. It says nothing
// about screening secrets.
//   python3 scripts/check-ui.py -- node dev/popoverFit.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const cases = [
  ['desktop, near the foot', { width: 1280, height: 800 }, { left: 200, top: 640, right: 700, bottom: 780 }],
  ['desktop, the whole window', { width: 1280, height: 800 }, { left: 0, top: 0, right: 1280, bottom: 800 }],
  ['desktop, short window', { width: 1280, height: 420 }, { left: 200, top: 150, right: 700, bottom: 300 }],
  ['phone, near the foot', { width: 390, height: 844 }, { left: 20, top: 700, right: 370, bottom: 830 }],
  ['phone, the whole window', { width: 390, height: 844 }, { left: 0, top: 0, right: 390, bottom: 844 }],
];
try {
  for (const [name, viewport, sel] of cases) {
    const page = await browser.newPage({ viewport });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(async (sel) => {
      const { state } = await import('/src/app.ts');
      const { openPopover } = await import('/src/drag/popover.ts');
      openPopover(state.projects[0], sel, '[Selected in Yoke]\n[REDACTED SECRET] and some words', () => {});
    }, sel);
    const pop = page.locator('.yk-pop');
    const send = pop.locator('.vc-send');
    await send.waitFor();
    await page.waitForTimeout(200);
    const text = await pop.innerText();
    assert.doesNotMatch(text, /screened|may miss secrets/, `${name}: no screening copy`);
    for (const [what, loc] of [['the message field', pop.locator('.vc-text').first()], ['Send', send]]) {
      const box = await loc.boundingBox();
      assert.ok(box, `${name}: ${what} is drawn`);
      assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width + 0.5 && box.y + box.height <= viewport.height + 0.5,
        `${name}: ${what} is on screen (${JSON.stringify(box)})`);
      // Nothing of the popover clips it: what is drawn at its middle is it.
      const hit = await loc.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return at === el || el.contains(at);
      });
      assert.ok(hit, `${name}: ${what} can be pressed`);
    }
    await page.screenshot({ path: `${out}/${name.replace(/[^a-z]+/g, '-')}.png` });
    assert.deepEqual(errors, [], `${name}: no page errors`);
    await page.close();
    console.log(`${name}: composer on screen and reachable`);
  }
} finally {
  await browser.close();
}
