// Headless check: the Board of a project moved to its server says what this Mac's bd copy found,
// naming each task, epic and memory by its pill, which opens it. "Got it" clears the tasks it put
// back while what only bd has stays listed. A task change redraws the note and leaves focus where it was.
// The Board of a project that shares a moved project's bd says whose copy that is.
//   python3 scripts/check-ui.py -- node dev/bdCopy.check.mjs OUT_DIR [chromium|webkit]
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

/** How every pill in the app names the mock's saved memory `crawl-rate-cap`. */
const MEMORY = 'mem-19so7v72';
const out = process.argv[2] ?? '.';
const name = process.argv[3] ?? 'chromium';
const browser = await { chromium, webkit }[name].launch({ headless: true, ...(name === 'chromium' && process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?bdcopy&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  const note = page.locator('.board .bd-copy');
  await note.waitFor();
  const pills = () => note.locator('p').evaluateAll((ps) => ps.map((p) => [...p.querySelectorAll('.pill-id, .mem-pill')].map((e) => e.textContent)));
  await note.locator('.mem-pill').waitFor();
  // The memory's pill is the compact id the rest of the app shows for it; its key is in the tooltip.
  assert.deepEqual(await pills(), [['task-7k2.4'], ['epic-7k2', MEMORY]]);
  assert.match(await note.locator('.mem-pill').getAttribute('title'), /^crawl-rate-cap$/m);
  assert.doesNotMatch(await note.textContent(), /yoke-|crawl-rate-cap/, 'no raw id or key');
  await page.screenshot({ path: `${out}/bd-copy-board.png` });
  await note.screenshot({ path: `${out}/bd-copy-note.png` });

  const controls = { 'Got it': '.bd-copy-seen', 'GitHub sync': '.board-tracker .btn',
    task: '.bd-copy p:first-child .pill-open', epic: '.bd-copy [data-epic-pill] .pill-open', memory: '.bd-copy .mem-pill' };
  const kept = {};
  for (const [i, [control, selector]] of Object.entries(controls).entries()) {
    const priority = i % 2 ? 3 : 1;
    const old = await page.locator(selector).elementHandle();
    await old.focus();
    await page.evaluate(async (priority) => {
      const { call, state } = await import('/src/app.ts');
      await call('bead_set_priority', { id: state.selected, bead: 'yoke-7k2.4', priority });
      window.dispatchEvent(new Event('focus'));
    }, priority);
    await note.locator('p:first-child .prio', { hasText: `P${priority}` }).waitFor();
    assert.equal(await old.evaluate((el) => el.isConnected), false, `${control} was drawn again`);
    kept[control] = await page.evaluate((selector) => document.activeElement === document.querySelector(selector), selector);
  }
  assert.deepEqual(kept, { 'Got it': true, 'GitHub sync': true, task: true, epic: true, memory: true }, 'focus stays through a redraw');

  await note.locator('.bd-copy-seen').click();
  await note.locator('p', { hasText: 'put it back' }).waitFor({ state: 'detached' });
  assert.deepEqual(await pills(), [['epic-7k2', MEMORY]]);
  assert.equal(await note.locator('.bd-copy-seen').count(), 0, 'nothing left to mark seen');
  await note.screenshot({ path: `${out}/bd-copy-seen.png` });

  await note.locator('.pill-open').click();
  await page.locator('.drawer-head .pill-id', { hasText: 'epic-7k2' }).waitFor();
  await page.locator('.drawer button.close').click();
  await note.locator('.mem-pill').click();
  await page.locator('main.memory').waitFor();

  await page.goto(`${process.env.YOKE_MOCK_URL}?bdcopy=shared&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  await note.waitFor();
  assert.deepEqual(await note.locator('p').allTextContents(), ['This project uses the same bd as Blue, which moved to its project server. bd here is a read-only copy of the tasks of Blue, so change them in Blue.']);
  assert.equal(await note.locator('button').count(), 0, 'nothing to press');
  await page.screenshot({ path: `${out}/bd-shared-board.png` });

  assert.deepEqual(errors, []);
  console.log(`bd copy check (${name}): ok`);
} finally {
  await browser.close();
}
