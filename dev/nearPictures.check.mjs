// Headless check that a lazy picture is fetched once it comes within 600px of view, before it shows,
// and not while it is further away: in the chat, in a task's panel, and where the page itself
// scrolls. Then that a browser without `scrollMargin` (Safari before 26) still loads what shows.
//   python3 scripts/check-ui.py --timeout 300 [--base origin/main] -- node dev/nearPictures.check.mjs
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const failures = [];
/** Seeds a thread of 60 pictures, 300x160 each. With `old`, the browser doesn't know scrollMargin. */
const seed = (old) => {
  const c = Object.assign(document.createElement('canvas'), { width: 300, height: 160 });
  window.refs = [];
  localStorage.setItem('yoke-mock-thread-01SEEDLOCAL', JSON.stringify(Array.from({ length: 60 }, (_, i) => {
    c.getContext('2d').fillStyle = `hsl(${i * 6} 60% 70%)`;
    c.getContext('2d').fillRect(0, 0, 300, 160);
    const data = c.toDataURL('image/png');
    window.refs.push(`yoke-image:01SEEDLOCAL.${i * 2 + 1}.0.${data.length}.300.160`);
    return [{ type: 'sent', id: `q${i}`, at: 1_000 + i * 10, to: '01SEEDLOCAL', label: 'Concierge', text: `Question ${i}` },
      { type: 'reply', id: `q${i}`, at: 1_001 + i * 10, file: `q${i}.md`, seq: null, is_final: true, text: `Answer ${i}.\n\n![Picture ${i}](${data})` }];
  }).flat()));
  const Native = window.IntersectionObserver;
  if (old) window.IntersectionObserver = class extends Native { constructor(cb, { scrollMargin: _, ...known } = {}) { super(cb, known); } };
};
/** Each picture in `box` (null: the page), and how far outside its view it is. */
const read = (box) => {
  const view = box ? document.querySelector(box).getBoundingClientRect() : { top: 0, bottom: innerHeight };
  return [...document.querySelectorAll(`${box ?? '.on-page'} .message-image`)].map((p) => {
    const r = p.getBoundingClientRect();
    return { name: p.getAttribute('aria-label'), away: Math.round(Math.max(view.top - r.bottom, r.top - view.bottom)), loaded: !p.classList.contains('loading') };
  });
};
/** Pictures up to `reach` px out of view must load, and those past 640px mustn't, but for `had`, loaded before a scroll. */
async function look(page, where, box, { reach = 560, had = [] } = {}) {
  await page.waitForFunction(`(${read})(${JSON.stringify(box)}).every((p) => p.away > ${reach} || p.loaded)`, null, { timeout: 5000 }).catch(() => {});
  const all = await page.evaluate(read, box);
  const near = all.filter((p) => p.away <= reach && (reach < 0 || p.away > 0)), far = all.filter((p) => p.away >= 640 && !had.includes(p.name));
  console.log(`${where}: ${near.filter((p) => p.loaded).length} of ${near.length} ${reach < 0 ? 'showing' : 'within 600px'} loaded, ${far.filter((p) => p.loaded).length} of ${far.length} further away loaded`);
  if (!near.length || !far.length || near.some((p) => !p.loaded) || far.some((p) => p.loaded)) failures.push(where);
  return all.filter((p) => p.loaded).map((p) => p.name);
}
for (const engine of [chromium, webkit]) for (const old of [false, true]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } }), at = `${engine.name()}${old ? ' without scrollMargin' : ''}`;
    await page.addInitScript(seed, old);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none`);
    await page.locator('.thread [data-msg="q59#0"] .message-image').waitFor();
    const had = await look(page, `${at}, the chat as it opens`, '.thread', { reach: old ? -1 : 560 });
    if (old) continue;
    await page.evaluate(() => { document.querySelector('.thread').scrollTop -= 3000; });
    await look(page, `${at}, the chat scrolled up`, '.thread', { had });
    await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
    await page.locator('main.board .card:not(.epic-card)').first().click();
    await page.locator('.drawer .task-panel-content').waitFor();
    for (const box of ['.drawer .task-panel-content', null]) {
      const scrolled = await page.evaluate(async (box) => {
        const { messageImage } = await import('/src/components/messageImage.ts');
        (await import('/src/chatImages.ts')).forgetImages();
        const list = Object.assign(document.createElement('div'), { className: 'on-page', style: box ? '' : 'position:absolute;top:0' });
        list.append(...window.refs.map((r, i) => messageImage(r, `Picture ${i}`, '01SEEDLOCAL')));
        (box ? document.querySelector(box) : document.documentElement).append(list);
        if (!box) window.scrollTo(0, 3000);
        return box ? 3000 : window.scrollY;
      }, box);
      assert.equal(scrolled, 3000, 'the page itself scrolls');
      await look(page, `${at}, ${box ? "a task's panel" : 'the page itself scrolling'}`, box);
      await page.evaluate(() => document.querySelector('.on-page').remove());
    }
  } finally { await browser.close(); }
}
assert.deepEqual(failures, []);
console.log('near pictures check passed');
