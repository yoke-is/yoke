// Fields on a phone are at least 16px, so iOS Safari doesn't zoom in on them; a Mac window as
// narrow (zoomed in) keeps their own sizes.
// python3 scripts/check-ui.py -- node dev/phoneInputs.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const out = process.argv[2];
if (!out) throw Error('usage: node dev/phoneInputs.check.mjs OUT_DIR');
await mkdir(out, { recursive: true });
const mock = process.env.YOKE_MOCK_URL;
const browser = await chromium.launch();
const sizes = async (phone, query, view) => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, ...(phone && { isMobile: true, hasTouch: true }) });
  await page.goto(`${mock}?${query}&signedin=1&update=none&filed=1`);
  await page.waitForSelector('html[data-mock-ready]');
  if (view) await page.evaluate(async (v) => (await import('/src/app.ts')).setView(v), view);
  await page.waitForTimeout(1500);
  const got = await page.evaluate(() => [...document.querySelectorAll('input:not([type=checkbox], [type=radio], [type=hidden]), textarea, select, [contenteditable]:not([contenteditable=false])')]
    .filter((el) => el.getBoundingClientRect().width > 0)
    .map((el) => [el.className || el.tagName, parseFloat(getComputedStyle(el).fontSize)]));
  if (phone) await page.screenshot({ path: `${out}/phone-fields-${view || 'chat'}-${query.match(/access=(\w+)/)[1]}.png` });
  await page.close();
  return got;
};
try {
  const phone = [
    ...await sizes(true, 'mode=guest&access=collaborator'),
    ...await sizes(true, 'mode=guest&access=viewer'),
    ...await sizes(true, 'mode=guest&access=collaborator&library=demo', 'library'),
  ];
  assert.ok(phone.some(([c]) => /vc-text/.test(c)), 'the chat composer is on the page');
  assert.ok(phone.some(([c]) => /composer-view-only/.test(c)), "a Viewer's composer is on the page");
  assert.ok(phone.some(([c]) => /lib-search/.test(c)), 'the Library search is on the page');
  assert.deepEqual(phone.filter(([, px]) => px < 16), [], 'no field under 16px on a phone');
  const mac = await sizes(false, 'mode=guest&access=collaborator&library=demo', 'library');
  assert.ok(mac.some(([c, px]) => /lib-search/.test(c) && px === 13), 'a Mac window as narrow keeps the Library search at its own 13px');
  console.log(`ok: ${phone.length} fields at 16px or more on a phone; a Mac window as narrow keeps their sizes`);
} finally {
  await browser.close();
}
