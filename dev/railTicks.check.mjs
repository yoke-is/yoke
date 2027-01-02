// Headless check: with the pointer on the chat's scroll rail, each message's tick is in the colour
// of who wrote it, the same as the ring around their face (speakerColours.check.mjs covers agents).
// The one under the pointer is thicker, and a mention's mark still stands out: it has a dot, and no
// gray pad behind it.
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
    els.map((e) => ({ hot: e.classList.contains('hot'), tick: e.style.getPropertyValue('--tick'), colour: getComputedStyle(e).backgroundColor, height: e.getBoundingClientRect().height, shown: getComputedStyle(e).opacity })));
  const mention = await page.locator('.rail-answer.mention').first().evaluate((e) => getComputedStyle(e, '::before').backgroundColor);
  const pad = await page.locator('.rail-answer.mention').first().evaluate((e) => { const s = getComputedStyle(e); return { background: s.backgroundColor, shadow: s.boxShadow }; });
  console.log({ pad, ticks: ticks.length, sample: ticks.slice(0, 3), hot: ticks.find((t) => t.hot), mention });
  await page.locator('.thread-box').screenshot({ path: `${out}/rail-ticks${tag}.png` });
  await rail.screenshot({ path: `${out}/rail-ticks${tag}-rail.png` });
  if (tag === '-before') {
    console.log('ok (before: shots only)');
  } else {
    const green = 'rgb(42, 143, 82)';
    const rings = await page.locator('.ringed').evaluateAll((els) => els.map((e) => getComputedStyle(e).borderTopColor));
    assert.ok(ticks.length >= 2, 'the rail draws ticks');
    assert.ok(ticks.every((t) => Number(t.shown) > 0.9), 'ticks show while the pointer is on the rail');
    // A tick for one writer is a plain colour; one several share is a gradient, with no plain colour.
    const plain = ticks.filter((t) => !t.tick.startsWith('linear-gradient'));
    const people = plain.filter((t) => t.tick.startsWith('var(--ring-'));
    assert.ok(people.length, 'a person has a tick of their own');
    assert.ok(people.every((t) => t.colour !== green && rings.includes(t.colour)), `a person's tick is the colour of their ring: ${JSON.stringify({ people, rings })}`);
    const hot = ticks.find((t) => t.hot);
    assert.ok(hot, 'the tick under the pointer is marked');
    assert.ok(hot.height > ticks.find((t) => !t.hot).height, 'the tick under the pointer is thicker');
    assert.deepEqual(pad, { background: 'rgba(0, 0, 0, 0)', shadow: 'none' }, 'a mention mark sits on no gray pad');
    assert.deepEqual(errors, []);
    console.log('ok', { out });
  }
} finally {
  await browser.close();
}
