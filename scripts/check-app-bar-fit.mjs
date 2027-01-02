// The app bar fits from the window's minimum width (760, tauri.conf.json) up, with the room relay
// down and up (the normal host case, with the plus after the people that invites another): nothing is cut off at the right, the
// project's name shows, and every view tab, action and Here/Away choice keeps its name for screen
// readers. From a 1000px window up the tabs also show their words: an icon alone leaves Memory
// easy to miss. With the relay up it
// also checks Build's own bar under the app bar with tasks that need the person (?needs=12): it
// fits too, the Board tab's name says how many, and neither bar shows a count beside it.
// With seven members (?members=7) their circles drop out whole, so they never push a control out.
// With the agents panel folded away the sidebar takes its width back and Discuss's own bar, on the
// row below, ends in the button that opens the panel again, with the panel's counts: that button
// shows whole on that row, its red count too,
// and its mark when another Mac can't be reached (?unreachable), its widest.
// Run: python3 scripts/check-ui.py -- node scripts/check-app-bar-fit.mjs [screenshot-prefix]
// APP_BAR_WIDTHS=700,720,... overrides the window widths for a sweep.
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
// Each page fetches the app's modules afresh, tens of thousands of requests in a run. One that fails
// or never ends leaves the page blank for good, whatever the bar looks like, so the page is opened
// again, in a new window. A third such page fails the check, with what each was waiting for.
const READY_MS = 20_000;
async function open(at, width, query, prepare = async () => {}) {
  for (let tries = 1; ; tries++) {
    const page = await browser.newPage({ viewport: { width, height: 700 } });
    page.setDefaultTimeout(READY_MS);
    const waiting = new Set();
    const wrong = [];
    const name = (request) => request.url().replace(/^https?:\/\/[^/]+/, '');
    page.on('request', (request) => waiting.add(request));
    page.on('requestfinished', (request) => waiting.delete(request));
    page.on('requestfailed', (request) => { waiting.delete(request); wrong.push(`${name(request)} failed: ${request.failure()?.errorText}`); });
    const broken = new Promise((_, no) => page.on('pageerror', (error) => {
      wrong.push(error.message);
      if (/dynamically imported module/.test(error.message)) no(error);
    }));
    broken.catch(() => {});
    try {
      await prepare(page);
      await page.goto(process.env.YOKE_MOCK_URL + query);
      await Promise.race([page.locator('html[data-mock-ready]').waitFor({ state: 'attached' }), broken]);
      return page;
    } catch (cause) {
      const left = [...waiting].map(name);
      const why = `${at}: the page never got ready (${[...wrong, `${left.length} requests unanswered${left.length ? `: ${left.slice(0, 5).join(', ')}` : ''}`].join('; ')})`;
      if (tries === 3) throw new Error(`${why}, three times in a row`, { cause });
      console.log(`${why}. Opening it again.`);
      await page.close();
    }
  }
}
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}) });
try {
  for (const [relay, variant] of [['down', ''], ['up', ''], ['up', 'ten'], ['up', 'members'], ['up', 'folded'], ['up', 'folded-unreachable']]) {
    for (const width of widths) {
      const at = `${width}px, relay ${relay}${variant ? `, ${variant}` : ''}`;
      const folded = variant.startsWith('folded');
      const fold = (page) => page.addInitScript(() => localStorage.setItem('yoke.panes.main', JSON.stringify({ panelCollapsed: true })));
      const page = await open(at, width, `?silent=1&update=none${relay === 'up' ? '&relay=up' : ''}${variant && !folded ? '&needs=12' : ''}${variant === 'members' ? '&members=7' : ''}${variant === 'folded-unreachable' ? '&unreachable' : ''}`, folded ? fold : undefined);
      await page.locator('.app-bar h1').waitFor({ state: 'attached' });
      // What each case adds arrives with the mock's data; the quiet window starts after it.
      if (relay === 'up') await page.locator('.side button.people-invite').waitFor({ state: 'attached' });
      if (variant && !folded) await page.locator('.view-toggle button[aria-label^="Build, "][aria-label*=" need you"]').waitFor({ state: 'attached' });
      if (folded) await page.locator('.build-bar button.agents-panel-open .agent-count.count-red').waitFor({ state: 'attached' });
      if (variant === 'folded-unreachable') await page.locator('.build-bar button.agents-panel-open .agents-unread-mark').waitFor({ state: 'attached' });
      if (variant === 'members') await page.locator('.member-avatar').first().waitFor({ state: 'attached' });
      await settled(page, at);
      const m = await page.evaluate(() => {
        const bar = document.querySelector('.app-bar');
        const shown = (el) => (el?.getBoundingClientRect().width ?? 0) > 0;
        return {
          scroll: bar.scrollWidth,
          client: bar.clientWidth,
          // How many member circles the row shows, and whether it cuts one part-way.
          circles: ((row) => { const r = row?.getBoundingClientRect(); const on = [...(row?.querySelectorAll('.member-avatar') ?? [])].map((c) => c.getBoundingClientRect()).filter((c) => c.top < r.bottom - 1); return { shown: on.length, cut: on.some((c) => c.right > r.right + 0.5 || c.bottom > r.bottom + 0.5) }; })(bar.querySelector('.member-avatars')),
          tabs: [...bar.querySelectorAll('.view-toggle button')].map((b) => b.getAttribute('aria-label')),
          words: [...bar.querySelectorAll('.view-toggle .view-word')].every(shown),
          invite: ((b) => b && ((r) => r.width >= 22 && r.right <= bar.getBoundingClientRect().right)(b.getBoundingClientRect()))(bar.querySelector('.bar-invite')),
          modeWords: ((w) => w.length === 2 && w.every(shown))([...bar.querySelectorAll('.availability-modes .mode-word')]),
          chips: bar.querySelectorAll('.needs-you-review, .review-needs-you').length,
          modes: [...bar.querySelectorAll('.availability-modes button')].map((b) => b.getAttribute('aria-label')),
          buildLabel: [...bar.querySelectorAll('.view-toggle button')].map((b) => b.getAttribute('aria-label')).find((l) => l?.startsWith('Build')),
          // How far the tabs' middle is from the bar's.
          off: ((t, b) => Math.abs((t.left + t.right) / 2 - (b.left + b.right) / 2))(bar.querySelector('.view-toggle').getBoundingClientRect(), bar.getBoundingClientRect()),
          // How far a control on either side reaches over the tabs: the sides can't grow, so what doesn't fit spills there.
          over: ((t) => Math.max(0, ...[...bar.querySelectorAll('.bar-side:not(.bar-end) > *')].map((c) => c.getBoundingClientRect()).filter((c) => c.width > 1).map((c) => c.right - t.left), ...[...bar.querySelectorAll('.bar-end > *')].map((c) => c.getBoundingClientRect()).filter((c) => c.width > 1).map((c) => t.right - c.left)))(bar.querySelector('.view-toggle').getBoundingClientRect()),
          active: ((b) => b && getComputedStyle(b).backgroundColor)(bar.querySelector('.view-toggle button[aria-pressed="true"]')),
          barCounts: bar.querySelectorAll('.badge').length,
          sub: ((b) => b && { scroll: b.scrollWidth, client: b.clientWidth })(document.querySelector('.build-bar')),
          // The button that opens a folded agents panel, and its red count: each whole inside Discuss's
          // bar, on the row below the app bar.
          opener: ((o) => {
            if (!o) return null;
            const row = document.querySelector('.build-bar').getBoundingClientRect();
            const inside = (el) => ((r) => !!r && r.width > 0 && r.right <= row.right + 0.5 && r.top >= bar.getBoundingClientRect().bottom && r.bottom <= row.bottom)(el?.getBoundingClientRect());
            const mark = o.querySelector('.agents-unread-mark');
            return { whole: inside(o), red: inside(o.querySelector('.count-red')), ...(mark ? { mark: inside(mark) } : {}) };
          })(document.querySelector('button.agents-panel-open')),
        };
      });
      if (process.argv[2]) await page.screenshot({ path: `${process.argv[2]}-${relay}${variant ? `-${variant}` : ''}-${width}.png`, clip: { x: 0, y: 0, width, height: 100 } });
      if (folded) assert.deepEqual(m.opener, { whole: true, red: true, ...(variant === 'folded-unreachable' ? { mark: true } : {}) }, `${at}: the button that opens the agents panel, its red count or its mark is cut off, missing or not on the row below the app bar`);
      else assert.equal(m.opener, null, `${at}: there is a button to open an agents panel that is open`);
      if (variant && !folded) assert.match(m.buildLabel ?? '', /^Build, \d\d tasks need you/, `${at}: the Build tab's name should say how many tasks need you`);
      assert.equal(m.barCounts, 0, `${at}: the app bar shows a count`);
      assert.equal(m.chips, 0, `${at}: a separate needs-you chip repeats the Build tab's count`);
      assert.ok(m.sub && m.sub.scroll <= m.sub.client, `${at}: Discuss's bar is missing or cut off (${JSON.stringify(m.sub)})`);
      if (variant === 'members') {
        assert.ok(!m.circles.cut, `${at}: a member circle is cut off part-way`);
        if (width >= 1200) assert.ok(m.circles.shown >= 3, `${at}: only ${m.circles.shown} member circles show`);
      }
      assert.equal(m.invite, relay === 'up' ? true : null, `${at}: the plus after the people is whole while sharing is up, and gone while it isn't`);
      assert.ok(m.scroll <= m.client, `${at}: app bar content is ${m.scroll}px in ${m.client}px`);
      assert.ok(m.tabs.every(Boolean), `${at}: a view tab has no name`);
      assert.deepEqual(m.tabs.map((t) => t.split(',')[0]), ['Discuss', 'Build', 'Ship', 'Use'], `${at}: the tabs`);
      assert.ok(m.over <= 0.5, `${at}: a control covers ${m.over}px of the tabs`);
      if (width >= 1200) assert.ok(m.off <= 1, `${at}: the tabs' middle is ${m.off}px from the bar's`);
      assert.equal(m.active, 'rgb(255, 178, 0)', `${at}: the open tab isn't amber`);
      assert.deepEqual(m.modes, ['Here', 'Away'], `${at}: a Here/Away choice has no name`);
      // The narrowest, a mid-width and the widest window pin when Here/Away shows its words.
      const shownWords = { hereAway: m.modeWords };
      const expectWords = width <= 760 ? { hereAway: false } : width === 1000 ? { hereAway: false } : width >= 1500 ? { hereAway: true } : null;
      if (expectWords) assert.deepEqual(shownWords, expectWords, `${at}: words shown`);
      if (width >= 1000) assert.ok(m.words, `${at}: the view tabs lost their words`);
      console.log(`${at}: app bar fits (${m.scroll}/${m.client}px)${variant === 'members' ? `, ${m.circles.shown} member circles` : ''}`);
      await page.close();
    }
  }
  // An invited person's bar says who they are; however long that is, the tabs and controls keep their places.
  for (const access of ['collaborator', 'owner']) for (const width of [910, 1000, 1280, 1500]) {
    const at = `${width}px, guest ${access}`;
    const page = await open(at, width, `?silent=1&update=none&mode=guest&access=${access}`);
    await page.locator('.app-bar .bar-end .meta').waitFor({ state: 'attached' });
    const m = await page.evaluate(async () => {
      const { state, render } = await import('/src/app.ts');
      state.joined[0].name = 'Maximiliana Featherstonehaugh-Cholmondeley the Third of Somewhere';
      render();
      await new Promise((r) => requestAnimationFrame(r));
      const box = (el) => el.getBoundingClientRect();
      const bar = document.querySelector('.app-bar');
      const who = bar.querySelector('.bar-end .meta');
      const [all, tabs] = [box(bar), box(bar.querySelector('.view-toggle'))];
      const right = [...bar.querySelectorAll('.bar-end > *')].map(box).filter((r) => r.width > 1);
      const role = document.createRange();
      role.selectNodeContents(who.lastChild);
      const [said, room] = [box(role), box(who)];
      return { role: said.width > 10 && said.left >= room.left - 0.5 && said.right <= room.right + 0.5, who: who.textContent, name: box(who.querySelector('.meta-name')).width, off: Math.abs((tabs.left + tabs.right) / 2 - (all.left + all.right) / 2), over: Math.max(0, ...right.map((r) => tabs.right - r.left)), past: Math.max(0, ...right.map((r) => r.right - all.right)) };
    });
    assert.ok(m.over <= 0.5 && m.past <= 0.5, `${at}: a long name pushes the bar's controls (${JSON.stringify(m)})`);
    assert.match(m.who, /Featherstonehaugh/, `${at}: the long name went before it was measured`);
    assert.ok(m.role, `${at}: the role is cut off`);
    if (width >= 1280) assert.ok(m.name > 40, `${at}: ${m.name}px of the name shows`);
    if (width >= 1280) assert.ok(m.off <= 1, `${at}: a long name moves the tabs ${m.off}px off the middle`);
    console.log(`${at}: a long name fits`);
    await page.close();
  }
} finally { await browser.close(); }
