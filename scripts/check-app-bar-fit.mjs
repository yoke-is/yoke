// The app bar fits from the window's minimum width (760, tauri.conf.json) up, with the room relay
// down and up (up adds Invite people, the normal host case): nothing is cut off at the right, the
// project's name shows, and every view tab, action and Here/Away choice keeps its name for screen
// readers. From a 1000px window up the tabs and the emergency Stop also show their words: an icon
// alone leaves Memory easy to miss, and an emergency control keeps its word.
// Run: python3 scripts/check-ui.py -- node scripts/check-app-bar-fit.mjs [screenshot-prefix]
// APP_BAR_WIDTHS=700,720,... overrides the window widths for a sweep.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
const widths = process.env.APP_BAR_WIDTHS ? process.env.APP_BAR_WIDTHS.split(',').filter(Boolean).map(Number) : [760, 800, 900, 980, 1000, 1100, 1200, 1250, 1260, 1270, 1300, 1400, 1500];
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}) });
try {
  for (const relay of ['down', 'up']) {
    for (const width of widths) {
      const page = await browser.newPage({ viewport: { width, height: 700 } });
      await page.goto(process.env.YOKE_MOCK_URL + `?silent=1&update=none${relay === 'up' ? '&relay=up' : ''}`);
      await page.locator('.app-bar h1').waitFor({ state: 'attached' });
      await page.waitForTimeout(1500);
      const m = await page.evaluate(() => {
        const bar = document.querySelector('.app-bar');
        const shown = (el) => (el?.getBoundingClientRect().width ?? 0) > 0;
        return {
          scroll: bar.scrollWidth,
          client: bar.clientWidth,
          name: bar.querySelector('h1').getBoundingClientRect().width,
          tabs: [...bar.querySelectorAll('.view-toggle button')].map((b) => b.getAttribute('aria-label')),
          words: [...bar.querySelectorAll('.view-toggle .view-word')].every(shown),
          actions: [...bar.querySelectorAll('.bar-act')].map((b) => b.getAttribute('aria-label')),
          invite: [...bar.querySelectorAll('.bar-act')].some((b) => b.getAttribute('aria-label') === 'Invite people'),
          stopWord: shown(bar.querySelector('.stop-act .bar-word')),
          modeWords: ((w) => w.length === 2 && w.every(shown))([...bar.querySelectorAll('.availability-modes .mode-word')]),
          needsWords: shown(bar.querySelector('.needs-you-review .needs-words')),
          needs: bar.querySelector('.review-needs-you')?.getAttribute('aria-label'),
          modes: [...bar.querySelectorAll('.availability-modes button')].map((b) => b.getAttribute('aria-label')),
        };
      });
      const at = `${width}px, relay ${relay}`;
      if (process.argv[2]) await page.screenshot({ path: `${process.argv[2]}-${relay}-${width}.png`, clip: { x: 0, y: 0, width, height: 70 } });
      assert.equal(m.invite, relay === 'up', `${at}: Invite people should show only with the relay up`);
      assert.ok(m.scroll <= m.client, `${at}: app bar content is ${m.scroll}px in ${m.client}px`);
      assert.ok(m.name > 0, `${at}: the project name is squeezed out`);
      assert.ok(m.tabs.every(Boolean), `${at}: a view tab has no name`);
      assert.ok(m.actions.every(Boolean), `${at}: an action button has no name`);
      assert.deepEqual(m.modes, ['Here', 'Away'], `${at}: a Here/Away choice has no name`);
      assert.match(m.needs ?? '', /^\d+ tasks? needs? you$/, `${at}: the needs-you button has no name`);
      // The narrowest, a mid-width and the widest window pin the collapse order: Stop keeps its word longest.
      const shownWords = { stop: m.stopWord, hereAway: m.modeWords, needsYou: m.needsWords };
      const expectWords = width <= 760 ? { stop: false, hereAway: false, needsYou: false } : width === 1000 ? { stop: true, hereAway: false, needsYou: false } : width >= 1500 ? { stop: true, hereAway: true, needsYou: true } : null;
      if (expectWords) assert.deepEqual(shownWords, expectWords, `${at}: words shown`);
      if (width >= 1000) assert.ok(m.words, `${at}: the view tabs lost their words`);
      if (width >= 1000) assert.ok(m.stopWord, `${at}: the emergency Stop lost its word`);
      console.log(`${at}: app bar fits (${m.scroll}/${m.client}px), name ${Math.round(m.name)}px`);
      await page.close();
    }
  }
} finally { await browser.close(); }
