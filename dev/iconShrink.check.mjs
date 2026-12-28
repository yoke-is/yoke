// An icon keeps its drawn size inside a button too small for it with its padding and border, as
// '.settings button' (padding 6px 12px, a border) gives a 22 px icon button.
//   python3 scripts/check-ui.py -- node dev/iconShrink.check.mjs
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  await page.goto(process.env.YOKE_MOCK_URL);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const width = await page.evaluate(() => {
    const host = document.createElement('div');
    host.className = 'settings';
    host.innerHTML = '<button style="width: 22px; height: 22px; display: inline-flex">'
      + '<svg class="icon" width="16" height="16" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/></svg></button>';
    document.body.append(host);
    return host.querySelector('svg').getBoundingClientRect().width;
  });
  assert.equal(width, 16, `the icon is drawn ${width} px wide in a 22 px Settings button`);
  console.log('ok   a 16 px icon stays 16 px wide in a 22 px Settings button');
} finally {
  await browser.close();
}
