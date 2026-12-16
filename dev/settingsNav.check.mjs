// Headless look at Settings' section list: every section is listed and in view, at each window size.
//   python3 scripts/check-ui.py -- node dev/settingsNav.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(process.env.YOKE_MOCK_URL);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'settings' }));
  const nav = page.locator('nav.settings-nav');
  await nav.locator('button').first().waitFor();
  // Sections that load later (integrations) settle before measuring.
  await page.waitForTimeout(500);
  const seen = [];
  // The window's smallest size (tauri.conf.json minWidth and minHeight) up to a large one.
  for (const [width, height] of [[760, 520], [760, 600], [1024, 760], [1280, 820], [1440, 1000]]) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(100);
    const fit = await page.evaluate(() => {
      const nav = document.querySelector('nav.settings-nav');
      const box = nav.getBoundingClientRect();
      const headings = [...document.querySelectorAll('.settings-content > section:not([hidden]) > h2')].map((h) => h.textContent);
      const buttons = [...nav.querySelectorAll('button')].map((b) => {
        const r = b.getBoundingClientRect();
        return { label: b.textContent, inNav: r.top >= box.top - 0.5 && r.bottom <= box.bottom + 0.5, inWindow: r.bottom <= innerHeight + 0.5 };
      });
      return { headings, buttons, scrolls: nav.scrollHeight > nav.clientHeight + 1 };
    });
    const labels = fit.buttons.map((b) => b.label);
    assert.deepEqual(labels, fit.headings, `${width}x${height}: one entry per section, in order`);
    const hidden = fit.buttons.filter((b) => !b.inNav || !b.inWindow).map((b) => b.label);
    assert.deepEqual(hidden, [], `${width}x${height}: entries out of view`);
    assert.equal(fit.scrolls, false, `${width}x${height}: the list scrolls inside itself`);
    seen.push({ size: `${width}x${height}`, entries: labels.length, last: labels.at(-1) });
    await page.screenshot({ path: `${out}/settings-nav-${width}x${height}.png` });
  }
  console.log(JSON.stringify(seen));
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
