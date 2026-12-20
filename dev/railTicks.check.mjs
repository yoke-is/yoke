// Headless check: with the pointer on the chat's scroll rail, each message's tick is a light blue,
// the one under the pointer a stronger blue, and a mention's mark the strongest, so it still stands out,
// with no gray pad behind it.
//   python3 scripts/check-ui.py --base origin/main -- node dev/railTicks.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?people&mentioned&relay=up&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.locator('.msg', { hasText: 'the launch date moved' }).first().waitFor();
  const rail = page.locator('.rail');
  const box = await rail.boundingBox();
  assert.ok(box, 'the chat has a scroll rail');
  // On the rail, between two ticks' worth of messages, as the pointer on the call was.
  await page.mouse.move(box.x + box.width - 8, box.y + box.height * 0.35);
  await page.waitForTimeout(400);
  const ticks = await page.locator('.rail-line:not(.rail-answers) i:not(.cur)').evaluateAll((els) =>
    els.map((e) => ({ hot: e.classList.contains('hot'), colour: getComputedStyle(e).backgroundColor, shown: getComputedStyle(e).opacity })));
  const mention = await page.locator('.rail-answer.mention').first().evaluate((e) => getComputedStyle(e, '::before').backgroundColor);
  const pad = await page.locator('.rail-answer.mention').first().evaluate((e) => { const s = getComputedStyle(e); return { background: s.backgroundColor, shadow: s.boxShadow }; });
  console.log({ pad, ticks: ticks.length, sample: ticks.slice(0, 3), hot: ticks.find((t) => t.hot), mention });
  await page.locator('.thread-box').screenshot({ path: `${out}/rail-ticks${tag}.png` });
  await rail.screenshot({ path: `${out}/rail-ticks${tag}-rail.png` });
  if (tag === '-before') {
    console.log('ok (before: shots only)');
  } else {
    // color-mix() computes to `color(srgb r g b)` in 0–1, a plain colour to `rgb(r, g, b)`.
    const rgb = (c) => c.replace(/^color\(srgb/, '').match(/[\d.]+/g).slice(0, 3).map((n) => (c.startsWith('color(') ? Number(n) * 255 : Number(n)));
    const blue = (c) => { const [r, g, b] = rgb(c); return b > r + 40 && b > g + 20; };
    assert.ok(ticks.length >= 2, 'the rail draws a tick per prompt');
    assert.ok(ticks.every((t) => Number(t.shown) > 0.9), 'ticks show while the pointer is on the rail');
    assert.ok(ticks.every((t) => blue(t.colour)), `every tick is blue: ${[...new Set(ticks.map((t) => t.colour))]}`);
    const rest = ticks.find((t) => !t.hot).colour;
    const hot = ticks.find((t) => t.hot);
    assert.ok(hot, 'the tick under the pointer is marked');
    const strength = (c) => 255 - Math.min(...rgb(c));
    assert.ok(strength(rest) < strength(hot.colour), 'the tick under the pointer is a stronger blue');
    assert.ok(strength(hot.colour) < strength(mention), 'a mention mark is the strongest blue');
    assert.deepEqual(pad, { background: 'rgba(0, 0, 0, 0)', shadow: 'none' }, 'a mention mark sits on no gray pad');
    assert.deepEqual(errors, []);
    console.log('ok', { out });
  }
} finally {
  await browser.close();
}
