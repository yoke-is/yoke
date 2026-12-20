// Headless check that a lazy picture is fetched once it comes within 600px of view, before it shows,
// and not while it is further away: in the chat, in a task's panel, in a scroll box that joins the
// page after its pictures, and with no scroll box at all. Then that a redrawn or closed view's
// pictures aren't watched or kept. Runs in Chromium and WebKit. With an OUT_DIR it saves a shot of
// pictures just scrolled to, while each takes 3 s to fetch.
//   python3 scripts/check-ui.py --timeout 400 [--base origin/main] -- node dev/nearPictures.check.mjs [OUT_DIR]
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const ID = '01SEEDLOCAL';
const out = process.argv[2] ?? null;
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const failures = [];

/** Seeds a thread of pictures of known size, and keeps track of every observer with the 600px margin. */
const setup = (page) => page.addInitScript(([key, id]) => {
  window.picture = (n) => {
    const c = Object.assign(document.createElement('canvas'), { width: 300, height: 160 });
    const x = c.getContext('2d');
    x.fillStyle = `hsl(${n * 37} 60% 70%)`;
    x.fillRect(0, 0, 300, 160);
    x.fillStyle = '#222';
    x.font = '40px sans-serif';
    x.fillText(`Picture ${n}`, 50, 95);
    return c.toDataURL('image/png');
  };
  localStorage.setItem(key, JSON.stringify(Array.from({ length: 60 }, (_, i) => [
    { type: 'sent', id: `q${i}`, at: 1_000 + i * 10, to: id, label: 'Concierge', text: `Question ${i}` },
    { type: 'reply', id: `q${i}`, at: 1_001 + i * 10, file: `q${i}.md`, seq: null, is_final: true, text: `Answer ${i}.\n\n![Picture ${i}](${window.picture(i)})` },
  ]).flat()));
  const live = (window.live = new Set());
  const Native = window.IntersectionObserver;
  window.IntersectionObserver = class extends Native {
    constructor(cb, options) {
      super(cb, options);
      this.els = [];
      if (options?.rootMargin === '600px') live.add(this);
    }
    observe(el) { this.els.push(new WeakRef(el)); super.observe(el); }
    unobserve(el) { this.els = this.els.filter((r) => r.deref() !== el); super.unobserve(el); }
    disconnect() { live.delete(this); super.disconnect(); }
  };
  window.frames2 = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
}, [`yoke-mock-thread-${ID}`, ID]);

/** Waits for the pictures of `box` that are within 600px of its view, then reports any that still
 *  aren't loaded, and any further away that are, but for those in `had`, loaded where the view was
 *  before. 40px either side of the line is left out. Returns the loaded ones' names. */
async function look(page, where, box, pictures, had = []) {
  const read = ([box, pictures]) => {
    const view = document.querySelector(box).getBoundingClientRect();
    return [...document.querySelectorAll(`${box} ${pictures}`)].map((p) => {
      const r = p.getBoundingClientRect();
      return { away: Math.round(Math.max(view.top - r.bottom, r.top - view.bottom)), loaded: !p.classList.contains('loading'), name: p.getAttribute('aria-label') };
    });
  };
  await page.waitForFunction(`(${read})(${JSON.stringify([box, pictures])}).every((p) => p.away > 560 || p.loaded)`, null, { timeout: 3000 }).catch(() => {});
  await page.evaluate(() => window.frames2());
  const all = await page.evaluate(read, [box, pictures]);
  const near = all.filter((p) => p.away > 0 && p.away <= 560), far = all.filter((p) => p.away >= 640 && !had.includes(p.name));
  const late = near.filter((p) => !p.loaded), early = far.filter((p) => p.loaded);
  console.log(`${where}: ${near.length - late.length} of ${near.length} off screen within 600px loaded, ${early.length} of ${far.length} further away loaded`);
  if (!near.length || !far.length) failures.push(`${where}: not set up, ${near.length} near and ${far.length} far`);
  if (late.length) failures.push(`${where}: not loaded at ${late.map((p) => p.away)}px from view`);
  if (early.length) failures.push(`${where}: loaded at ${early.map((p) => p.away)}px from view`);
  return all.filter((p) => p.loaded).map((p) => p.name);
}
const expect = (what, got, want) => {
  console.log(`${what}: ${JSON.stringify(got)}`);
  if (JSON.stringify(got) !== JSON.stringify(want)) failures.push(`${what}: ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
};

async function run(engine) {
  const name = engine.name();
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await setup(page);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.thread [data-msg="q59#0"] .message-image').waitFor();

    const opened = await look(page, `${name}, the chat as it opens`, '.thread', '.message-image');
    await page.evaluate(() => { document.querySelector('.thread').scrollTop -= 3000; });
    await look(page, `${name}, the chat scrolled up`, '.thread', '.message-image', opened);

    if (out) {
      // Each fetch now takes 3 s: scroll to pictures that were off screen and look at once.
      await page.evaluate(() => {
        const core = window.__TAURI_INTERNALS__, invoke = (window.quickInvoke = core.invoke);
        core.invoke = async (cmd, ...a) => { if (cmd === 'chat_image') await new Promise((r) => setTimeout(r, 3000)); return invoke(cmd, ...a); };
        document.querySelector('.thread').scrollTop -= 560;
      });
      await page.evaluate(() => window.frames2());
      await page.locator('.thread-box').screenshot({ path: `${out}/near-pictures-${name}${tag}.png` });
      await page.evaluate(() => { window.__TAURI_INTERNALS__.invoke = window.quickInvoke; });
    }

    // Redrawn, the pictures taken off the page are no longer watched; closed, neither is the thread.
    const watched = () => page.evaluate(async () => {
      await window.frames2();
      const inBoxes = [...window.live].filter((o) => o.root);
      return { gone: inBoxes.flatMap((o) => o.els).filter((r) => !r.deref()?.isConnected).length, closed: inBoxes.filter((o) => !o.root.isConnected).length };
    });
    await page.evaluate(async () => (await import('/src/app.ts')).render());
    expect(`${name}, still watched after a redraw`, await watched(), { gone: 0, closed: 0 });
    await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
    const card = page.locator('main.board .card:not(.epic-card)').first();
    await card.waitFor();
    expect(`${name}, still watched after leaving the chat`, await watched(), { gone: 0, closed: 0 });

    // The same pictures in a task's panel, which scrolls in its own box.
    await card.click();
    await page.locator('.drawer .task-panel-content').waitFor();
    await page.evaluate(async () => {
      const { messageImage } = await import('/src/components/messageImage.ts');
      const { forgetImages } = await import('/src/chatImages.ts');
      const refs = [...JSON.parse(localStorage.getItem('yoke-mock-thread-01SEEDLOCAL'))].flatMap((e, i) => {
        const m = /\((data:image[^)]+)\)/.exec(e.text);
        return m ? [`yoke-image:01SEEDLOCAL.${i}.0.${m[1].length}.300.160`] : [];
      });
      forgetImages();
      const list = document.createElement('div');
      list.className = 'in-panel';
      list.append(...refs.map((r, i) => messageImage(r, `Picture ${i}`, '01SEEDLOCAL')));
      document.querySelector('.drawer .task-panel-content').append(list);
    });
    await look(page, `${name}, a task's panel`, '.drawer .task-panel-content', '.in-panel .message-image');

    // Plain rows 100px tall, each 100px further down: which are near, by how far down they start.
    const rows = await page.evaluate(async () => {
      const { whenNear } = await import('/src/components/messageImage.ts');
      const make = (shown, n = 30) => Array.from({ length: n }, (_, i) => {
        const row = Object.assign(document.createElement('div'), { style: 'height:100px' });
        whenNear(row, () => shown.push(i));
        return row;
      });
      const box = document.createElement('div');
      box.style.cssText = 'position:fixed;top:0;left:0;width:200px;height:200px;overflow:auto;z-index:99';
      const late = [];
      box.append(...make(late));
      await window.frames2();
      const before = late.length;
      document.body.append(box);
      await window.frames2();
      const joined = Math.max(...late);
      box.remove();
      await window.frames2();
      const left = [...window.live].some((o) => o.root === box);
      document.body.append(box);
      await window.frames2();
      box.scrollTop = 1000;
      await window.frames2();
      const back = Math.max(...late);
      box.remove();
      // No scroll box: straight on the page, from its bottom edge down.
      const none = [];
      const page = document.createElement('div');
      page.style.cssText = `position:absolute;top:${innerHeight}px;left:0;width:200px`;
      page.append(...make(none));
      document.documentElement.append(page);
      await window.frames2();
      page.remove();
      return { before, joined, left, back, none: Math.max(...none) };
    });
    // 200px of view and 600 past it: rows 0-7 (a row that only touches the line counts too, so 8),
    // and scrolled to 1000, up to 18. With no box, 600 past the window's edge: 0-5, and 6 touching.
    expect(`${name}, rows in a box that joins the page later, leaves and comes back, and in no box`, rows, { before: 0, joined: 8, left: false, back: 18, none: 6 });

    if (engine === chromium) {
      await page.evaluate(async () => {
        const { whenNear } = await import('/src/components/messageImage.ts');
        const make = () => { const el = Object.assign(document.createElement('div'), { style: 'height:100px' }); whenNear(el, () => {}); return el; };
        const box = document.createElement('div');
        box.style.cssText = 'position:fixed;top:0;left:0;height:200px;overflow:auto';
        box.append(...Array.from({ length: 30 }, make));
        document.body.append(box);
        await window.frames2();
        window.kept = [...[...box.children].slice(10), ...Array.from({ length: 20 }, make)].map((el) => new WeakRef(el));
        box.remove();
        await window.frames2();
      });
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('HeapProfiler.collectGarbage');
      expect(`${name}, pictures kept in memory after they left the page or never joined it`, await page.evaluate(() => window.kept.filter((r) => r.deref()).length), 0);
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

for (const engine of [chromium, webkit]) await run(engine);
assert.deepEqual(failures, [], failures.join('\n'));
console.log('near pictures check passed');
