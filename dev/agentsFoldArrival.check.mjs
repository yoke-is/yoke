// python3 scripts/check-ui.py -- node dev/agentsFoldArrival.check.mjs
// With the agents panel folded away, messages arriving here and in another project leave one
// button in the bar to open it again: a redraw that keeps the bar from the last draw doesn't add a
// second, and one that draws it anew still has it.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const HERE = '01SEEDLOCAL';
const ELSEWHERE = '01SEEDREMOTEREPO';

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // Polls come every 700 ms, so each arrival is drawn within the wait below.
  await page.addInitScript(() => {
    const every = window.setInterval.bind(window);
    window.setInterval = (f, ms, ...rest) => every(f, ms === 15_000 || ms === 5_000 ? 700 : ms === 20_000 ? 1e9 : ms, ...rest);
  });
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent&calm&signedin=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('aside.panel .agents-collapse').click();
  await page.locator('.agents-panel-open').waitFor();
  await page.waitForTimeout(2000);
  const openers = () => page.locator('.agents-panel-open').count();
  // The bar the button sits in, marked so a redraw that replaces it shows.
  const bar = () => page.evaluate(() => {
    const b = document.querySelector('.agents-panel-open').parentElement.closest('#app > .window > *');
    // A property, not an attribute: the redraw compares attributes to decide what it keeps.
    const kept = b.__foldMark === true;
    b.__foldMark = true;
    return kept;
  });
  await bar();
  const counts = { folded: await openers() };
  const kept = {};
  for (const [id, tag] of [[HERE, 'near'], [HERE, 'again'], [ELSEWHERE, 'far']]) {
    await page.evaluate(() => { window.__draws = 0; window.__drew = () => { window.__draws += 1; }; });
    await page.evaluate(([id, tag]) => import('/src/app.ts').then(({ call }) => call('chat_record', { id, event: { type: 'posted', id: tag, at: Date.now(), file: `${tag}.md`, text: `Arrived ${tag}.` } })), [id, tag]);
    // Drawn: here in the thread; in another project, once the poll that brings it has come.
    if (id === HERE) await page.locator('.thread', { hasText: `Arrived ${tag}.` }).waitFor();
    else await page.waitForFunction(() => window.__draws > 0);
    counts[tag] = await openers();
    kept[tag] = await bar();
  }
  console.log(JSON.stringify(counts));
  // A draw of the whole window makes the bar anew, with its one button.
  await page.evaluate(() => import('/src/app.ts').then(({ render }) => render()));
  counts.drawn = await openers();
  kept.drawn = await bar();
  console.log(`bar kept: ${JSON.stringify(kept)}`);
  assert.deepEqual(counts, { folded: 1, near: 1, again: 1, far: 1, drawn: 1 });
  // A message leaves the bar as it was, here or in another project; a full draw replaces it.
  assert.deepEqual(kept, { near: true, again: true, far: true, drawn: false });
  assert.equal(await page.locator('aside.panel').count(), 0, 'the panel stays folded');
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
