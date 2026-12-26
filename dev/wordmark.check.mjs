// Headless shots, in Chromium and WebKit (the app's engine), of every place the app draws the yoke wordmark, in light and
// dark system appearance: the sidebar's one-line lockup, the first-run welcome, the sign-up page and the README's dark logo.
//   python3 scripts/check-ui.py --base origin/main -- node dev/wordmark.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'now';
const mock = process.env.YOKE_MOCK_URL;
const origin = new URL(mock).origin;
for (const [engine, type, executablePath] of [['chromium', chromium, process.env.CHROME_PATH], ['webkit', webkit]]) {
  const browser = await type.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  try {
    for (const colorScheme of ['light', 'dark']) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme });
      const path = (name) => `${out}/${tag}-${engine}-${colorScheme}-${name}.png`;
      const shot = (name, target) => target.screenshot({ path: path(name) });
      // The app replaces its whole window when it redraws, so an element screenshot can lose its element
      // midway. This measures the part in one step, once its wordmark has loaded, and frames the page there.
      const appShot = async (name, selector) => {
        const box = await page.waitForFunction((selector) => {
          const el = document.querySelector(selector);
          const mark = el?.matches('img') ? el : el?.querySelector('img.lockup-line');
          if (!mark?.complete || !mark.naturalWidth) return null;
          const { x, y, width, height } = el.getBoundingClientRect();
          return width && height ? { x, y, width, height } : null;
        }, selector);
        await page.screenshot({ path: path(name), clip: await box.jsonValue() });
      };

      await page.goto(mock);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      await appShot('sidebar', '.side .side-top');

      await page.goto(`${mock}?mode=fresh`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      await appShot('welcome', '.welcome .lockup');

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
}
