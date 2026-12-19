// Headless check: a message waiting on your answer is a filled dark-red dot on the chat's scroll rail,
// the size of the current prompt's amber dot and centred on the same line; an @-mention stays a blue bar.
//   python3 scripts/check-ui.py -- node dev/railAnswerDot.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 3 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?people&mentioned&asks&prompts=30&relay=up&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.locator('.msg', { hasText: 'the launch date moved' }).first().waitFor();
  await page.locator('.rail-answer:not(.mention)').first().waitFor();
  await page.locator('.rail-line i.cur').first().waitFor();
  await page.waitForTimeout(300);
  const drawn = await page.evaluate(() => {
    const box = (el, pseudo) => {
      const s = getComputedStyle(el, pseudo);
      return { w: parseFloat(s.width), h: parseFloat(s.height), radius: s.borderRadius, colour: s.backgroundColor, ring: s.boxShadow };
    };
    const amberEl = document.querySelector('.rail-line i.cur');
    const redEl = document.querySelector('.rail-answer:not(.mention)');
    const blueEl = document.querySelector('.rail-answer.mention');
    const a = amberEl.getBoundingClientRect();
    const r = redEl.getBoundingClientRect();
    const red = box(redEl, '::before');
    // The dot sits at the button's right end, pulled out by its negative right margin.
    const redCentre = r.right - parseFloat(getComputedStyle(redEl, '::before').marginRight) - red.w / 2;
    const probe = document.createElement('i');
    probe.style.background = 'var(--bad)';
    document.body.append(probe);
    const bad = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return { amber: box(amberEl), red, blue: blueEl && box(blueEl, '::before'), amberCentre: a.left + a.width / 2, redCentre, bad, rail: document.querySelector('.rail').getBoundingClientRect().toJSON() };
  });
  console.log(JSON.stringify(drawn));
  await page.locator('.thread-box').screenshot({ path: `${out}/rail-answer-dot${tag}.png` });
  // The marks sit near the end of the thread: the rail's last 120 px, at 3x.
  const { x, bottom, width } = drawn.rail;
  await page.screenshot({ path: `${out}/rail-answer-dot${tag}-zoom.png`, clip: { x: x - 20, y: bottom - 120, width: width + 28, height: 120 } });
  assert.deepEqual([drawn.red.w, drawn.red.h], [drawn.amber.w, drawn.amber.h], 'the red dot is the amber dot\'s size');
  assert.equal(drawn.red.radius, '50%', 'the red mark is round');
  assert.equal(drawn.red.colour, drawn.bad, 'the red dot is --bad');
  assert.equal(drawn.red.ring, 'none', 'the red dot is filled, with no ring');
  assert.ok(Math.abs(drawn.redCentre - drawn.amberCentre) <= 0.5, `centred on the amber dot's line (${drawn.redCentre} vs ${drawn.amberCentre})`);
  assert.ok(drawn.blue && drawn.blue.radius === '2px' && drawn.blue.w > drawn.blue.h, 'a mention stays a blue bar');
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
