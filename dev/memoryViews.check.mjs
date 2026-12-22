// Headless check of the Memory page: Timeline or Graph fills the page one at a time, no task shows,
// the creator filter narrows both, the detail opens beside either, and a second visit shows what
// Memory had at once.
//   python3 scripts/check-ui.py -- node dev/memoryViews.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const width of [760, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 820 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const visit = (name) => page.locator('nav.side button.add').filter({ hasText: new RegExp(`^${name}$`) }).click();
    const pick = (name) => page.locator('.mem-view-switch button').filter({ hasText: name }).click();
    const settled = () => page.waitForFunction(() => document.querySelector('.mem-refreshing')?.textContent === '' && document.querySelector('.mem-timeline .mem-card'));
    await visit('Memory');
    await settled();
    await page.screenshot({ path: `${out}/timeline-${width}.png` });
    const text = await page.locator('main.memory').innerText();
    assert.doesNotMatch(text, /Work in flight/);
    assert.equal(await page.locator('.mem-map').count(), 0, 'the graph is not under the timeline');
    // The switch sits in the bar, beside the page's name, and nothing runs off the window.
    const at = await page.evaluate(() => {
      const box = (s) => document.querySelector(s).getBoundingClientRect();
      return { crumb: box('.page-breadcrumb').right, on: box('.mem-view-switch').left, wide: document.documentElement.scrollWidth - innerWidth, list: box('.mem-timeline').height };
    });
    assert.ok(at.on >= at.crumb && at.on - at.crumb < 40, JSON.stringify(at));
    assert.ok(at.wide <= 0 && at.list > 250, JSON.stringify(at));
    await page.locator('.mem-timeline .mem-history-select').first().click();
    await page.locator('.mem-body > .side-panel').waitFor();
    await page.screenshot({ path: `${out}/timeline-open-${width}.png` });
    await page.keyboard.press('Escape');
    await page.locator('.side-panel').waitFor({ state: 'detached' });

    const who = page.locator('select.mem-who-filter');
    const names = await who.locator('option').allInnerTexts();
    const person = await who.locator('option[value^="person:"]').first().getAttribute('value');
    const before = await page.locator('.mem-timeline .mem-row').count();
    await who.selectOption(person);
    const rows = await page.locator('.mem-timeline .mem-row .mem-who').allInnerTexts();
    assert.ok(rows.length > 0 && rows.length < before, `${rows.length} of ${before}`);
    assert.ok(rows.every((r) => r.startsWith(person.slice('person:'.length))), rows.join(' | '));
    await pick('Graph');
    await page.locator('.mem-project-tag').first().waitFor();
    assert.equal(await page.locator('.mem-timeline').count(), 0);
    await who.selectOption('all');
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${out}/graph-${width}.png` });
    const groups = await page.locator('.mem-plex-group .mem-thought-title').allInnerTexts();
    assert.deepEqual(groups, ['Rules', 'Decisions', 'Preferences', 'People', 'Memories']);
    assert.equal(await page.locator('[data-node^="bead:"]').count(), 0);
    await pick('Timeline');

    // Away and back: the first frame already has the memories, not "Reading the chat…".
    await visit('Library');
    await page.locator('main.memory').waitFor({ state: 'detached' });
    const first = await page.evaluate(() => new Promise((done) => {
      new MutationObserver((_, watch) => {
        const main = document.querySelector('main.memory');
        if (main) { watch.disconnect(); done(main.querySelectorAll('.mem-timeline .mem-row').length); }
      }).observe(document.body, { childList: true, subtree: true });
      [...document.querySelectorAll('nav.side button.add')].find((b) => b.textContent.trim().startsWith('Memory')).click();
    }));
    assert.equal(first, before, 'a second visit starts with what Memory had');
    assert.deepEqual(errors, [], `${width}px page errors`);
    console.log({ width, before, names, first });
    await page.close();
  }
} finally {
  await browser.close();
}
