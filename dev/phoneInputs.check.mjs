// Fields on a phone-wide page are at least 16px, so iOS Safari doesn't zoom in on them; at the
// Mac app's narrowest window they keep their own size.
// python3 scripts/check-ui.py -- node dev/phoneInputs.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const out = process.argv[2];
if (!out) throw Error('usage: node dev/phoneInputs.check.mjs OUT_DIR');
await mkdir(out, { recursive: true });
const mock = process.env.YOKE_MOCK_URL;
const browser = await chromium.launch();
const sizes = async (width, query, view) => {
  const page = await browser.newPage({ viewport: { width, height: 844 } });
  await page.goto(`${mock}?${query}&signedin=1&update=none&filed=1`);
  await page.waitForSelector('html[data-mock-ready]');
  if (view) await page.evaluate(async (v) => (await import('/src/app.ts')).setView(v), view);
  await page.waitForTimeout(1500);
  const got = await page.evaluate(() => [...document.querySelectorAll('input:not([type=checkbox], [type=radio], [type=hidden]), textarea, select, [contenteditable]:not([contenteditable=false])')]
    .filter((el) => el.getBoundingClientRect().width > 0)
    .map((el) => [el.className || el.tagName, parseFloat(getComputedStyle(el).fontSize)]));
  if (width < 600) await page.screenshot({ path: `${out}/phone-fields-${view || 'chat'}-${width}.png` });
  await page.close();
  return got;
};
try {
  const phone = [
    ...await sizes(390, 'mode=guest&access=collaborator'),
    ...await sizes(390, 'mode=guest&access=viewer'),
    ...await sizes(390, 'mode=guest&access=collaborator&library=demo', 'library'),
  ];
  assert.ok(phone.some(([c]) => /vc-text/.test(c)), 'the chat composer is on the page');
  assert.ok(phone.some(([c]) => /composer-view-only/.test(c)), "a Viewer's composer is on the page");
  assert.ok(phone.some(([c]) => /lib-search/.test(c)), 'the Library search is on the page');
  assert.deepEqual(phone.filter(([, px]) => px < 16), [], 'no field under 16px on a phone');
  const mac = await sizes(760, 'mode=guest&access=collaborator&library=demo', 'library');
  assert.ok(mac.some(([c, px]) => /lib-search/.test(c) && px < 16), 'the Mac app keeps the Library search at its own size');
  console.log(`ok: ${phone.length} fields at 16px or more on a phone; the Mac app's narrowest window keeps their sizes`);
} finally {
  await browser.close();
}
