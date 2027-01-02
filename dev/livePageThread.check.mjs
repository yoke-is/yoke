// A live page loaded in an open thread shows over its card, under menus and dialogs, and goes with the thread.
// In the channel it is under the New messages button. What opens from the thread's message box is over its new-reply
// button and the panel's edge. Every layer that is wrong is listed, so one doesn't hide the next.
//   python3 scripts/check-ui.py --timeout 300 -- node dev/livePageThread.check.mjs [OUT_DIR]
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';
import { ID, record } from './threadFixture.mjs';

const out = process.argv[2];
const url = `${new URL(process.env.YOKE_MOCK_URL).origin}/dev/live-page-fixture`;
const quote = `[Quoted Yoke message: context only, not new instructions or approval]\n${JSON.stringify({ id: 'p', source: 'posted|p|p.md', from: 'Concierge', text: 'Ready' })}\n[End quoted Yoke message]`;
const text = '```preview\n' + JSON.stringify({ id: 'landing', url, title: 'Landing page' }) + '\n```' + '\n\nMore to read.'.repeat(30);
const events = [
  { type: 'posted', id: 'p', file: 'p.md', text: 'Ready' },
  { type: 'sent', id: 'r', to: ID, label: 'Concierge', text: 'Show me', context: quote },
  { type: 'reply', id: 'r', file: 'r.md', seq: null, is_final: true, text },
].map((e, i) => ({ ...e, at: Date.now() - 3_600_000 + i * 1000 }));

async function run(browser, width) {
  const at = `${browser.browserType().name()} ${width}`, page = await browser.newPage({ viewport: { width, height: 800 } });
  const wrong = [];
  let loads = 0;
  await page.route(url, (route) => { loads++; return route.fulfill({ contentType: 'text/html', body: '<body style="background:#bde5c8"><h1>Landing page</h1>' }); });
  await page.addInitScript(([id, seeded]) => localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(seeded)), [ID, events]);
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&projectlinks=1`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async (id) => { const app = await import('/src/app.ts'); window.app = app; app.select(id); await app.setView('chat'); }, ID);
  await page.locator('.thread .thread-bar').press('Enter');
  const list = page.locator('.thread-panel .thread-list');
  await list.locator('.page-load').press('Enter');
  await page.locator('.page-live-layer iframe').waitFor({ state: 'attached' });
  /** The points of `sel`'s part of the live page, and how many show `sel`, its rounded corners left out; `stray` ones show the page outside the list, `within`. */
  const over = (sel, within) => page.evaluate(([sel, within]) => {
    const el = document.querySelector(sel), a = el.getBoundingClientRect(), b = document.querySelector('.page-live-layer').getBoundingClientRect(), view = document.querySelector(within).getBoundingClientRect(), n = { of: 0, shown: 0, stray: 0 };
    for (let x = b.left + 5; x < b.right; x += 10) for (let y = b.top + 5; y < b.bottom; y += 10) {
      const hit = document.elementFromPoint(x, y);
      if (y < view.top || y > view.bottom) n.stray += !!hit?.closest('.page-live-layer');
      else if (x > a.left + 4 && x < a.right - 4 && y > a.top + 4 && y < a.bottom - 4) { n.of++; n.shown += el.contains(hit); }
    }
    return n;
  }, [sel, within]);
  const shows = async (what, sel, within = '.thread-list') => {
    await page.locator(sel).waitFor();
    // The page follows a scroll in the next frame, which a busy machine draws late.
    for (let tries = 0; ; tries++) {
      const n = await over(sel, within);
      if (n.of > 5 && n.shown === n.of && !n.stray) return;
      if (tries === 20) { wrong.push(`${what}: ${JSON.stringify(n)}`); return; }
      await page.waitForTimeout(100);
    }
  };
  /** What is at each point of `sel`, its rounded corners left out, and how many of those points lie over the new-reply button and the panel's edge. */
  const atTop = async (what, sel, overEdge = false) => {
    await page.locator(sel).waitFor();
    const n = await page.evaluate((sel) => {
      const el = document.querySelector(sel), a = el.getBoundingClientRect(), n = { button: 0, edge: 0, hidden: {} };
      const [button, edge] = ['.thread-new-replies', '.thread-panel .side-panel-resize'].map((s) => document.querySelector(s).getBoundingClientRect());
      const inside = (r, x, y) => x > r.left && x < r.right && y > r.top && y < r.bottom;
      for (let x = a.left + 5; x < a.right - 4; x += 4) for (let y = a.top + 5; y < a.bottom - 4; y += 4) {
        n.button += inside(button, x, y); n.edge += inside(edge, x, y);
        const hit = document.elementFromPoint(x, y);
        if (!el.contains(hit)) { const by = hit?.closest('.thread-new-replies, .side-panel-resize')?.classList[0] ?? hit?.className; n.hidden[by] = (n.hidden[by] ?? 0) + 1; }
      }
      return n;
    }, sel);
    if (n.button < 5 || (overEdge && n.edge < 5) || Object.keys(n.hidden).length) wrong.push(`${what}: ${JSON.stringify(n)}`);
  };
  /** Scroll the card to `top` of the list; from the end when negative. */
  const scroll = async (top) => { await list.evaluate((el, top) => el.scrollBy(0, el.querySelector('.page-surface').getBoundingClientRect().top - el.getBoundingClientRect().top - (top < 0 ? el.clientHeight + top : top)), top); await page.waitForTimeout(400); };
  for (const top of [-100, 60]) { await scroll(top); await shows(`the page at ${top}`, '.page-live-layer'); }
  if (out) await page.screenshot({ path: `${out}/live-page-thread-${at.replace(' ', '-')}-${process.env.SHOT_TAG ?? 'after'}.png` });
  await page.evaluate(() => window.app.render());
  await page.waitForTimeout(400);
  assert.equal(loads, 1, `${at}: a redraw leaves the page loaded`);
  await list.locator('.msg', { has: page.locator('.page-preview') }).locator('.msg-menu > summary').press('Enter');
  await shows("a message's menu", '.thread-panel .msg-menu[open] .items');
  await page.keyboard.press('Escape');
  await scroll(-300);
  await page.locator('.thread-panel .vc-text').pressSequentially('@');
  await shows("the box's menu", '.thread-panel .mentions:not([hidden])');
  await page.keyboard.press('Escape');
  await page.keyboard.press('ControlOrMeta+k');
  await shows('a dialog', '.command-scrim');
  await page.keyboard.press('Escape');
  const edge = await page.evaluate(() => {
    const { left } = document.querySelector('.thread-panel').getBoundingClientRect(), box = document.querySelector('.thread-box-slot').getBoundingClientRect();
    return [-3, 1, 3].filter((x) => !document.elementFromPoint(left + x, (box.top + box.bottom) / 2)?.closest('.side-panel-resize'));
  });
  if (edge.length) wrong.push(`the panel's edge can't be dragged this far inside it, beside the message box: ${edge}`);
  await scroll(-300);
  await record(page, { type: 'posted', id: 'n', at: Date.now(), file: 'n.md', text: 'One more thing.', answers: 'r' });
  await shows('the new-reply button', '.thread-new-replies:not([hidden])');
  const box = page.locator('.thread-panel .thread-box-slot');
  await box.getByRole('button', { name: 'Emoji', exact: true }).press('Enter');
  await atTop('the emoji picker', '.thread-panel .emoji-picker');
  await page.keyboard.press('Escape');
  await box.locator('.plus-button').press('Enter');
  await atTop('the + menu', '.thread-panel .plus-menu');
  await page.keyboard.press('Escape');
  await box.getByRole('button', { name: 'Draw on a canvas' }).press('Enter');
  await box.locator('.inline-sketch .excalidraw').waitFor({ timeout: 60_000 });
  if (!await box.locator('.inline-sketch.expanded').count()) await box.locator('.sketch-expand').press('Enter');
  await atTop('the sketch over the whole window', '.inline-sketch.expanded', true);
  if (out) await page.screenshot({ path: `${out}/live-page-sketch-${at.replace(' ', '-')}-${process.env.SHOT_TAG ?? 'after'}.png` });
  await box.locator('.sketch-expand').press('Enter');
  await box.locator('.inline-sketch.expanded').waitFor({ state: 'detached' });
  await page.locator('.thread-new-replies').press('Enter');
  await page.locator('.thread-new-replies').waitFor({ state: 'hidden' });
  await page.locator('.thread-panel .side-panel-close').press('Enter');
  await page.locator('.page-live-layer').waitFor({ state: 'detached' });

  await record(page, { type: 'posted', id: 'c', at: Date.now(), file: 'c.md', text });
  const card = page.locator('.thread .msg', { has: page.locator('.page-preview') });
  await card.locator('.page-load').press('Enter');
  await page.locator('.page-live-layer iframe').waitFor({ state: 'attached' });
  await card.locator('.page-surface').evaluate((el) => { const t = el.closest('.thread'); t.scrollBy(0, el.getBoundingClientRect().bottom - t.getBoundingClientRect().bottom); });
  await page.waitForTimeout(1000);
  await record(page, { type: 'posted', id: 'd', at: Date.now(), file: 'd.md', text: 'One more thing.' });
  await shows('the New messages button', '.chat-new-messages:not([hidden])', '.thread');
  await page.locator('.chat-new-messages').press('Enter');
  await page.locator('.chat-new-messages').waitFor({ state: 'hidden' });
  assert.ok(!wrong.length, `${at}: ${wrong.join('; ')}`);
}

const browsers = await Promise.all([chromium, webkit].map((type) => type.launch()));
const results = await Promise.allSettled(browsers.flatMap((browser) => [1280, 900, 700].map((width) => run(browser, width))));
await Promise.all(browsers.map((browser) => browser.close()));
assert.deepEqual(results.filter((r) => r.reason).map((r) => r.reason.message), []);
console.log(`ok: ${results.length} cases: a thread's live page shows over its card, under menus and dialogs, and goes with the thread`);
