// openSettings works whether the mock starts signed out or signed in (`signedin`), whose account
// menus open from different buttons.
//   python3 scripts/check-ui.py -- node dev/settingsSignedIn.check.mjs
import { chromium } from 'playwright-core';
import { openSettings } from './settings.mjs';

const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const query of ['', '?signedin=1']) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    await page.goto(process.env.YOKE_MOCK_URL + query);
    await page.locator('html[data-mock-ready]').waitFor();
    await openSettings(page);
    console.log(`ok   Settings opens from ${query || 'a signed-out page'}`);
    await page.close();
  }
} finally {
  await browser.close();
}
