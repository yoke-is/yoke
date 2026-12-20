// Headless shots of every place the app draws the yoke wordmark, in light and dark system appearance:
// the sidebar's one-line lockup, the first-run welcome, the sign-up page and the README's dark logo.
//   python3 scripts/check-ui.py --base origin/main -- node dev/wordmark.check.mjs OUT_DIR
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'now';
const mock = process.env.YOKE_MOCK_URL;
const origin = new URL(mock).origin;
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const colorScheme of ['light', 'dark']) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme });
    const shot = (name, target) => target.screenshot({ path: `${out}/${tag}-${colorScheme}-${name}.png` });

    await page.goto(mock);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.side .lockup-line').waitFor();
    await shot('sidebar', page.locator('.side .side-top'));

    await page.goto(`${mock}?mode=fresh`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.welcome .lockup').waitFor();
    await shot('welcome', page.locator('.welcome .lockup'));

    await page.goto(`${origin}/dev/sign-up.html`);
    await shot('sign-up', page.locator('main.card'));

    await page.setContent(`<body style="margin:0"><div style="display:inline-block;background:#15140F;padding:24px"><img src="${origin}/docs/readme/yoke-logo-dark.svg" width="190"></div></body>`);
    await page.locator('img').evaluate((img) => img.decode());
    await shot('readme-dark', page.locator('div'));
    await page.close();
  }
} finally {
  await browser.close();
}
