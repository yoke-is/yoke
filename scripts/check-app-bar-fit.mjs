// The app bar fits from the window's minimum width (760, tauri.conf.json) up: nothing is cut off
// at the right, the project's name shows, and every view tab keeps its name for screen readers.
// From a 1000px window up the tabs also show their names: an icon alone leaves Memory easy to miss.
// The emergency Stop keeps its word from 1000px up too; 980px guards the bar's fit just below that.
// Run: python3 scripts/check-ui.py -- node scripts/check-app-bar-fit.mjs [screenshot-prefix]
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}) });
try {
  for (const width of [760, 980, 1000, 1400]) {
    const page = await browser.newPage({ viewport: { width, height: 700 } });
    await page.goto(process.env.YOKE_MOCK_URL + '?silent=1&update=none');
    await page.locator('.app-bar h1').waitFor({ state: 'attached' });
    await page.waitForTimeout(1500);
    const m = await page.evaluate(() => {
      const bar = document.querySelector('.app-bar');
      return {
        scroll: bar.scrollWidth,
        client: bar.clientWidth,
        name: bar.querySelector('h1').getBoundingClientRect().width,
        tabs: [...bar.querySelectorAll('.view-toggle button')].map((b) => b.getAttribute('aria-label')),
        words: [...bar.querySelectorAll('.view-toggle .view-word')].every((w) => w.getBoundingClientRect().width > 0),
        actions: [...bar.querySelectorAll('.bar-act')].map((b) => b.getAttribute('aria-label')),
        stopWord: (bar.querySelector('.stop-act .bar-word')?.getBoundingClientRect().width ?? 0) > 0,
      };
    });
    if (process.argv[2]) await page.screenshot({ path: `${process.argv[2]}-${width}.png`, clip: { x: 0, y: 0, width, height: 70 } });
    assert.ok(m.scroll <= m.client, `${width}px: app bar content is ${m.scroll}px in ${m.client}px`);
    assert.ok(m.name > 0, `${width}px: the project name is squeezed out`);
    assert.ok(m.tabs.every(Boolean), `${width}px: a view tab has no name`);
    assert.ok(m.actions.every(Boolean), `${width}px: an action button has no name`);
    if (width >= 1000) assert.ok(m.words, `${width}px: the view tabs lost their words`);
    // An emergency control keeps its word from a 1000px window up.
    if (width >= 1000) assert.ok(m.stopWord, `${width}px: the emergency Stop lost its word`);
    console.log(`${width}px: app bar fits (${m.scroll}/${m.client}px), name ${Math.round(m.name)}px`);
    await page.close();
  }
} finally { await browser.close(); }
