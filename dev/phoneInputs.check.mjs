// Fields on a touch screen are at least 16px, so iOS Safari doesn't zoom in on them; a Mac window
// as narrow keeps their own sizes.
// python3 scripts/check-ui.py -- node dev/phoneInputs.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2];
if (!out) throw Error('usage: node dev/phoneInputs.check.mjs OUT_DIR');
await mkdir(out, { recursive: true });
const mock = process.env.YOKE_MOCK_URL;
const fieldSizes = async (browser, { touch, label, query, view }) => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, ...(touch && { isMobile: true, hasTouch: true }) });
  await page.goto(`${mock}?${query}&signedin=1&update=none&filed=1`);
  await page.waitForSelector('html[data-mock-ready]');
  if (view) await page.evaluate(async (v) => (await import('/src/app.ts')).setView(v), view);
  await page.waitForTimeout(1500);
  const got = await page.evaluate(() => [...document.querySelectorAll('input:not([type=checkbox], [type=radio], [type=hidden]), textarea, select, [contenteditable]:not([contenteditable=false])')]
    .filter((el) => el.getBoundingClientRect().width > 0)
    .map((el) => [el.className || el.tagName, parseFloat(getComputedStyle(el).fontSize)]));
  if (touch) await page.screenshot({ path: `${out}/phone-fields-${label}-${browser.browserType().name()}.png` });
  await page.close();
  return got;
};
const pages = [
  { label: 'chat', query: 'mode=guest&access=collaborator' },
  { label: 'viewer', query: 'mode=guest&access=viewer' },
  { label: 'library', query: 'mode=guest&access=collaborator&library=demo', view: 'library' },
];
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    const phone = [];
    for (const p of pages) phone.push(...await fieldSizes(browser, { ...p, touch: true }));
    for (const name of ['vc-text', 'composer-view-only', 'lib-search']) assert.ok(phone.some(([c]) => c.includes(name)), `${name} is on the page`);
    assert.deepEqual(phone.filter(([, px]) => px < 16), [], `no field under 16px on a phone in ${engine.name()}`);
    const mac = await fieldSizes(browser, { ...pages[2], touch: false });
    assert.ok(mac.some(([c, px]) => c.includes('lib-search') && px < 16), 'a Mac window as narrow keeps the Library search at its own size');
    console.log(`ok (${engine.name()}): ${phone.length} fields at 16px or more on a phone; a Mac window as narrow keeps their sizes`);
  } finally {
    await browser.close();
  }
}
