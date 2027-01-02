// Headless look at Settings' section list: every section is listed at each window size. From the default
// window (1280x820) up every entry is in view without scrolling; a shorter window scrolls the list, with a
// scrollbar drawn, and keeps the current section in view as the page scrolls.
// Runs in Chromium and in WebKit, which the Mac app draws with. Headless Chromium hides every scrollbar,
// so only WebKit can show whether the list's is drawn.
//   python3 scripts/check-ui.py -- node dev/settingsNav.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { openSettings } from './settings.mjs';

const out = process.argv[2] ?? tmpdir();
// The default window's height (tauri.conf.json): every section fits from here up.
const FITS_FROM = 820;
const failures = [];
const seen = {};
for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await engine.launch({ headless: true, ...(engine === chromium && process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(process.env.YOKE_MOCK_URL);
    await page.locator('html[data-mock-ready]').waitFor();
    await openSettings(page);
    // Integrations add their sections as they load: measure once the list matches them.
    const SECTIONS = '.settings-content > section:not([hidden]) > h2';
    await page
      .waitForFunction((sel) => {
        const listed = document.querySelectorAll('nav.settings-nav button').length;
        return listed > 0 && listed === document.querySelectorAll(sel).length;
      }, SECTIONS, { timeout: 10_000 })
      .catch((e) => assert.fail(`the section list never matched the sections on the page: ${e.message}`));
    const measure = () => page.evaluate((sel) => {
      const nav = document.querySelector('nav.settings-nav');
      const box = nav.getBoundingClientRect();
      const shown = (b) => {
        const r = b.getBoundingClientRect();
        // A pixel's slack: scrollTop is whole pixels, rows are not, so a list scrolled to its end can clip a fraction.
        return r.top >= box.top - 1 && r.bottom <= box.bottom + 1 && r.bottom <= innerHeight + 0.5;
      };
      const buttons = [...nav.querySelectorAll('button')];
      const current = nav.querySelector('[aria-current="location"]');
      return {
        headings: [...document.querySelectorAll(sel)].map((h) => h.textContent),
        labels: buttons.map((b) => b.textContent),
        hidden: buttons.filter((b) => !shown(b)).map((b) => b.textContent),
        scrolls: nav.scrollHeight > nav.clientHeight + 1,
        // A drawn scrollbar takes width; an overlay one (hidden until scrolled) takes none.
        scrollbar: nav.offsetWidth - nav.clientWidth,
        current: current?.textContent,
        currentShown: !!current && shown(current),
      };
    }, SECTIONS);
    seen[name] = [];
    // The window's smallest size (tauri.conf.json minWidth and minHeight) up to a large one.
    // 1100 and 1101 sit either side of where rows get denser.
    for (const [width, height] of [[760, 520], [760, 600], [1024, 760], [1280, 820], [1440, 1000], [1024, 1100], [1024, 1101]]) {
      const size = `${name} ${width}x${height}`;
      const shot = `${out}/settings-nav-${name}-${width}x${height}`;
      await page.setViewportSize({ width, height });
      await page.locator('main').evaluate((m) => { m.scrollTop = 0; });
      const fit = await measure();
      if (fit.labels.join('|') !== fit.headings.join('|')) failures.push(`${size}: entries ${fit.labels} for sections ${fit.headings}`);
      if (height >= FITS_FROM) {
        if (fit.hidden.length) failures.push(`${size}: out of view: ${fit.hidden.join(', ')}`);
        if (fit.scrolls) failures.push(`${size}: the list scrolls inside itself`);
      } else if (fit.scrolls) {
        if (name === 'webkit' && fit.scrollbar < 4) failures.push(`${size}: the list scrolls with no scrollbar drawn (${fit.scrollbar}px)`);
        // Scroll the page down with the wheel, as a person does: the current section stays in the list's view.
        await page.mouse.move(width - 200, height / 2);
        const atEnd = () => page.locator('main').evaluate((m) => m.scrollTop + m.clientHeight >= m.scrollHeight - 1);
        for (let i = 0; i < 400 && !(await atEnd()); i++) await page.mouse.wheel(0, 400);
        if (!(await atEnd())) failures.push(`${size}: the wheel never reached the page's end`);
        // At the page's end the scroll spy picks the last section, however short (onScroll in src/settings.ts).
        const last = fit.labels.at(-1);
        await page.waitForFunction((l) => document.querySelector('nav.settings-nav [aria-current="location"]')?.textContent === l, last, { timeout: 5_000 }).catch(() => {});
        const bottom = await measure();
        if (bottom.current !== last) failures.push(`${size}: at the page's end the current section is ${bottom.current}, not ${last}`);
        if (!bottom.currentShown) failures.push(`${size}: at the page's end the current section, ${bottom.current}, is out of the list's view`);
        await page.screenshot({ path: `${shot}-end.png` });
        // And back up: the first section shows again.
        await page.locator('main').evaluate((m) => { m.scrollTop = 0; });
        await page.waitForFunction((l) => document.querySelector('nav.settings-nav [aria-current="location"]')?.textContent === l, fit.labels[0], { timeout: 5_000 }).catch(() => {});
        const top = await measure();
        if (!top.currentShown) failures.push(`${size}: back at the top the current section, ${top.current}, is out of the list's view`);
      }
      seen[name].push({ size: `${width}x${height}`, entries: fit.labels.length, scrolls: fit.scrolls, scrollbar: fit.scrollbar, hidden: fit.hidden.length });
      await page.screenshot({ path: `${shot}.png` });
    }
    failures.push(...errors.map((e) => `${name}: page error: ${e}`));
  } finally {
    await browser.close();
  }
}
console.log(JSON.stringify(seen));
assert.deepEqual(failures, []);
