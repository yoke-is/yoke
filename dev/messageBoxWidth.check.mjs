// Headless check that the message box, and a notice above it, have the messages' left and right edges
// while the channels list shows (beside the messages, and above them in a narrow chat), at four window widths, and keeps the chat's full width for a sketch.
//   python3 scripts/check-ui.py -- node dev/messageBoxWidth.check.mjs [OUT_DIR]
// With OUT_DIR it saves a picture at each width. Run by hand, like the other dev/*.check.mjs.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2];
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const wrong = [];
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
  await page.locator('.thread-box > .channels').waitFor();
  const edges = () => page.evaluate(() => {
    const of = (q) => { const r = document.querySelector(q).getBoundingClientRect(); return { left: Math.round(r.left), right: Math.round(r.right) }; };
    const main = document.querySelector('main.chat');
    const notice = Object.assign(document.createElement('p'), { className: 'notice', textContent: 'A notice above the message box' });
    main.insertBefore(notice, main.querySelector(':scope > .composer-wrap'));
    const found = { narrow: main.classList.contains('narrow'), messages: of('.thread .col'), box: of('.composer-wrap .vc-box'), notice: of('main.chat > .notice') };
    notice.remove();
    return found;
  });
  for (const width of [900, 1100, 1280, 1600]) {
    await page.setViewportSize({ width, height: 860 });
    await page.waitForTimeout(400);
    const { narrow, messages, box, notice } = await edges();
    assert.equal(narrow, width === 900, `the channels list is above the messages only at 900px, not at ${width}px`);
    console.log(`${width}px: messages ${messages.right - messages.left}px (${messages.left} to ${messages.right}), box ${box.right - box.left}px (${box.left} to ${box.right})`);
    if ([box, notice].some((e) => e.left !== messages.left || e.right !== messages.right)) wrong.push(width);
    if (out) await page.screenshot({ path: `${out}/message-box-${width}.png` });
  }
  assert.deepEqual(wrong, [], `the box or the notice has different edges from the messages at these widths: ${wrong}`);
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.waitForTimeout(400);
  const before = await edges();
  await page.evaluate(() => document.querySelector('.composer-wrap').classList.add('sketching'));
  const sketching = await edges();
  assert.ok(sketching.box.right - sketching.box.left > before.box.right - before.box.left, 'a sketch gets the wider box');
  assert.deepEqual(errors, []);
  console.log('ok: the message box lines up with the messages');
} finally {
  await browser.close();
}
