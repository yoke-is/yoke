// The app bar fits from the window's minimum width (760, tauri.conf.json) up, with the room relay
// down and up (up adds Invite people, the normal host case): nothing is cut off at the right, the
// project's name shows, and every view tab, action and Here/Away choice keeps its name for screen
// readers. From a 1000px window up the tabs and the emergency Stop also show their words: an icon
// alone leaves Memory easy to miss, and an emergency control keeps its word. With the relay up it
// also checks a two-digit needs-you count on the Board tab (?needs=12 adds tasks), the bar's only
// needs-you count.
// With seven members (?members=7) their circles drop out whole, so they never push a control out.
// Run: python3 scripts/check-ui.py -- node scripts/check-app-bar-fit.mjs [screenshot-prefix]
// APP_BAR_WIDTHS=700,720,... overrides the window widths for a sweep. 1293 is the narrowest window
// whose bar (1061px) shows the action buttons' words, the tightest fit.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
const widths = process.env.APP_BAR_WIDTHS ? process.env.APP_BAR_WIDTHS.split(',').filter(Boolean).map(Number) : [760, 800, 900, 980, 1000, 1100, 1200, 1250, 1260, 1270, 1280, 1293, 1300, 1400, 1500];
// The bar is measured once it has stopped changing: its markup and width the same for 400ms, read
// on each frame. A fixed sleep made the run's length grow with the runner's load until CI's
// deadline cut it off; this waits only as long as the bar takes to settle, up to 10s a page.
async function settled(page, at) {
  await page.evaluate(() => delete window.__barSettle);
  await page.waitForFunction(() => {
    const bar = document.querySelector('.app-bar');
    const now = `${bar?.scrollWidth}|${bar?.clientWidth}|${bar?.innerHTML}`;
    const s = (window.__barSettle ??= { at: performance.now(), last: now });
    if (s.last !== now) Object.assign(s, { at: performance.now(), last: now });
    return performance.now() - s.at >= 400;
  }, null, { polling: 'raf', timeout: 10_000 }).catch((e) => {
    throw new Error(`${at}: the app bar kept changing for 10s, so it was never measured`, { cause: e });
  });
}
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}) });
try {
  for (const [relay, variant] of [['down', ''], ['up', ''], ['up', 'ten'], ['up', 'members']]) {
    for (const width of widths) {
      const page = await browser.newPage({ viewport: { width, height: 700 } });
      await page.goto(process.env.YOKE_MOCK_URL + `?silent=1&update=none${relay === 'up' ? '&relay=up' : ''}${variant ? '&needs=12' : ''}${variant === 'members' ? '&members=7' : ''}`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      await page.locator('.app-bar h1').waitFor({ state: 'attached' });
      // What each case adds arrives with the mock's data; the quiet window starts after it.
      if (relay === 'up') await page.locator('.bar-act[aria-label="Invite people"]').waitFor({ state: 'attached' });
      if (variant) await page.locator('.view-toggle .badge:not(.waiting)').first().waitFor({ state: 'attached' });
      if (variant === 'members') await page.locator('.member-avatar').first().waitFor({ state: 'attached' });
      await settled(page, `${width}px, relay ${relay}${variant ? `, ${variant}` : ''}`);
      const m = await page.evaluate(() => {
        const bar = document.querySelector('.app-bar');
        const shown = (el) => (el?.getBoundingClientRect().width ?? 0) > 0;
        return {
          scroll: bar.scrollWidth,
          client: bar.clientWidth,
          // How many member circles the row shows, and whether it cuts one part-way.
          circles: ((row) => { const r = row?.getBoundingClientRect(); const on = [...(row?.querySelectorAll('.member-avatar') ?? [])].map((c) => c.getBoundingClientRect()).filter((c) => c.top < r.bottom - 1); return { shown: on.length, cut: on.some((c) => c.right > r.right + 0.5 || c.bottom > r.bottom + 0.5) }; })(bar.querySelector('.member-avatars')),
          name: bar.querySelector('h1').getBoundingClientRect().width,
          tabs: [...bar.querySelectorAll('.view-toggle button')].map((b) => b.getAttribute('aria-label')),
          words: [...bar.querySelectorAll('.view-toggle .view-word')].every(shown),
          actions: [...bar.querySelectorAll('.bar-act')].map((b) => b.getAttribute('aria-label')),
          invite: [...bar.querySelectorAll('.bar-act')].some((b) => b.getAttribute('aria-label') === 'Invite people'),
          stopWord: shown(bar.querySelector('.stop-act .bar-word')),
          modeWords: ((w) => w.length === 2 && w.every(shown))([...bar.querySelectorAll('.availability-modes .mode-word')]),
          chips: bar.querySelectorAll('.needs-you-review, .review-needs-you').length,
          modes: [...bar.querySelectorAll('.availability-modes button')].map((b) => b.getAttribute('aria-label')),
          count: bar.querySelector('.view-toggle .badge:not(.waiting)')?.textContent,
        };
      });
      const at = `${width}px, relay ${relay}${variant ? `, ${variant}` : ''}`;
      if (process.argv[2]) await page.screenshot({ path: `${process.argv[2]}-${relay}${variant ? `-${variant}` : ''}-${width}.png`, clip: { x: 0, y: 0, width, height: 70 } });
      if (variant) assert.match(m.count ?? '', /^\d\d$/, `${at}: the Board tab's needs-you count should be two digits`);
      assert.equal(m.chips, 0, `${at}: a separate needs-you chip repeats the Board tab's count`);
      if (variant === 'members') {
        assert.ok(!m.circles.cut, `${at}: a member circle is cut off part-way`);
        if (width >= 1200) assert.ok(m.circles.shown >= 3, `${at}: only ${m.circles.shown} member circles show`);
      }
      assert.equal(m.invite, relay === 'up', `${at}: Invite people should show only with the relay up`);
      assert.ok(m.scroll <= m.client, `${at}: app bar content is ${m.scroll}px in ${m.client}px`);
      assert.ok(m.name > 0, `${at}: the project name is squeezed out`);
      assert.ok(m.tabs.every(Boolean), `${at}: a view tab has no name`);
      assert.ok(m.actions.every(Boolean), `${at}: an action button has no name`);
      assert.deepEqual(m.modes, ['Here', 'Away'], `${at}: a Here/Away choice has no name`);
      // The narrowest, a mid-width and the widest window pin the collapse order: Stop keeps its word longest.
      const shownWords = { stop: m.stopWord, hereAway: m.modeWords };
      const expectWords = width <= 760 ? { stop: false, hereAway: false } : width === 1000 ? { stop: true, hereAway: false } : width >= 1500 ? { stop: true, hereAway: true } : null;
      if (expectWords) assert.deepEqual(shownWords, expectWords, `${at}: words shown`);
      if (width >= 1000) assert.ok(m.words, `${at}: the view tabs lost their words`);
      if (width >= 1000) assert.ok(m.stopWord, `${at}: the emergency Stop lost its word`);
      console.log(`${at}: app bar fits (${m.scroll}/${m.client}px), name ${Math.round(m.name)}px${variant === 'members' ? `, ${m.circles.shown} member circles` : ''}`);
      await page.close();
    }
  }
} finally { await browser.close(); }
