// Headless look at Settings' section list: every section is listed and in view, at each window size.
//   python3 scripts/check-ui.py -- node dev/settingsNav.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';

const out = process.argv[2] ?? tmpdir();
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(process.env.YOKE_MOCK_URL);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'settings' }));
  const nav = page.locator('nav.settings-nav');
  // Integrations add their sections as they load: measure once the list matches them.
  const SECTIONS = '.settings-content > section:not([hidden]) > h2';
  await page
    .waitForFunction((sel) => {
      const listed = document.querySelectorAll('nav.settings-nav button').length;
      return listed > 0 && listed === document.querySelectorAll(sel).length;
    }, SECTIONS, { timeout: 10_000 })
    .catch((e) => assert.fail(`the section list never matched the sections on the page: ${e.message}`));
  const seen = [];
  const failures = [];
  // The window's smallest size (tauri.conf.json minWidth and minHeight) up to a large one.
  // 559/561 and 779/781 sit either side of where rows get denser.
  for (const [width, height] of [[760, 520], [760, 559], [760, 561], [760, 600], [1024, 739], [1024, 779], [1024, 781], [1280, 820], [1440, 1000]]) {
    await page.setViewportSize({ width, height });
    const fit = await page.evaluate((sel) => {
      const nav = document.querySelector('nav.settings-nav');
      const box = nav.getBoundingClientRect();
      const headings = [...document.querySelectorAll(sel)].map((h) => h.textContent);
      const buttons = [...nav.querySelectorAll('button')].map((b) => {
        const r = b.getBoundingClientRect();
        return { label: b.textContent, inNav: r.top >= box.top - 0.5 && r.bottom <= box.bottom + 0.5, inWindow: r.bottom <= innerHeight + 0.5 };
      });
      return { headings, buttons, scrolls: nav.scrollHeight > nav.clientHeight + 1 };
    }, SECTIONS);
    const labels = fit.buttons.map((b) => b.label);
    const hidden = fit.buttons.filter((b) => !b.inNav || !b.inWindow).map((b) => b.label);
    if (labels.join('|') !== fit.headings.join('|')) failures.push(`${width}x${height}: entries ${labels} for sections ${fit.headings}`);
    if (hidden.length) failures.push(`${width}x${height}: out of view: ${hidden.join(', ')}`);
    if (fit.scrolls) failures.push(`${width}x${height}: the list scrolls inside itself`);
    seen.push({ size: `${width}x${height}`, entries: labels.length, last: labels.at(-1) });
    await page.screenshot({ path: `${out}/settings-nav-${width}x${height}.png` });
  }
  console.log(JSON.stringify(seen));
  assert.deepEqual(failures, []);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
