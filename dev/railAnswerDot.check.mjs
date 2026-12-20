// Headless check: each mark on the chat's scroll rail is its bar plus a filled dot the size of the
// current prompt's amber dot, centred on the same line: red for a message waiting on your answer,
// blue for an @-mention.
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
  await page.locator('.rail-answer.mention').first().waitFor();
  await page.locator('.rail-line i.cur').first().waitFor();
  // Let the rail's fades and the thread's scroll settle before measuring and shooting.
  await page.waitForTimeout(1500);
  const drawn = await page.evaluate(() => {
    const colour = (v) => {
      const probe = document.createElement('i');
      probe.style.background = v;
      document.body.append(probe);
      const c = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return c;
    };
    const style = (el, pseudo) => {
      const s = getComputedStyle(el, pseudo);
      return { content: s.content, w: parseFloat(s.width), h: parseFloat(s.height), right: parseFloat(s.right), radius: s.borderRadius, colour: s.backgroundColor, ring: s.boxShadow };
    };
    const mark = (el) => {
      const r = el.getBoundingClientRect();
      const bar = style(el, '::before');
      const dot = style(el, '::after');
      return { bar, dot, dotCentre: r.right - dot.right - dot.w / 2 };
    };
    const a = document.querySelector('.rail-line i.cur').getBoundingClientRect();
    return {
      amber: style(document.querySelector('.rail-line i.cur')),
      amberCentre: a.left + a.width / 2,
      red: mark(document.querySelector('.rail-answer:not(.mention)')),
      blue: mark(document.querySelector('.rail-answer.mention')),
      bad: colour('var(--bad)'),
      mention: colour('var(--mention)'),
      rail: document.querySelector('.rail').getBoundingClientRect().toJSON(),
    };
  });
  console.log(JSON.stringify(drawn));
  await page.locator('.thread-box').screenshot({ path: `${out}/rail-marks${tag}.png` });
  // The marks sit near the end of the thread: the rail's last 120 px, at 3x.
  const { x, bottom, width } = drawn.rail;
  await page.screenshot({ path: `${out}/rail-marks${tag}-zoom.png`, clip: { x: x - 20, y: bottom - 120, width: width + 28, height: 120 } });
  for (const [name, m, want] of [['red', drawn.red, drawn.bad], ['blue', drawn.blue, drawn.mention]]) {
    assert.ok(m.bar.w > m.bar.h && m.bar.radius === '2px' && m.bar.colour === want, `the ${name} mark keeps its bar`);
    assert.notEqual(m.dot.content, 'none', `the ${name} mark has a dot`);
    assert.deepEqual([m.dot.w, m.dot.h], [drawn.amber.w, drawn.amber.h], `the ${name} dot is the amber dot's size`);
    assert.equal(m.dot.radius, '50%', `the ${name} dot is round`);
    assert.equal(m.dot.colour, want, `the ${name} dot is the bar's colour`);
    assert.equal(m.dot.ring, 'none', `the ${name} dot is filled, with no ring`);
    assert.ok(Math.abs(m.dotCentre - drawn.amberCentre) <= 0.5, `the ${name} dot is centred on the amber dot's line (${m.dotCentre} vs ${drawn.amberCentre})`);
  }
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
