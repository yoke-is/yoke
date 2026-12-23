// Headless check that a reader held mid-thread sees nothing move. 20 updates stream in: new
// posts, progress notes, pictures, notes on turns above the view (one with a picture WebKit
// sizes late) and below it, and notes on the turn of the reply at the top of the view, which
// renumber its replies. Every painted frame records the top visible message and its offset;
// that message, known by its text, must stay within 1px of where it was at every frame. Then a
// reader at the very top must stay there as a notice appears above the turns, and opening Project
// details just below the top must leave its summary where it was. Runs in Chromium
// and in WebKit, the engine of the Mac app's window.
//   python3 scripts/check-ui.py --timeout 300 -- node dev/threadHold.check.mjs
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { PNG, seedThread, record as recordIn } from './threadFixture.mjs';

// 320×160, so a picture above the view takes real height once it is decoded.
const WIDE = 'iVBORw0KGgoAAAANSUhEUgAAAUAAAACgCAIAAADywSLLAAABaElEQVR42u3TwQkAAAgDsY7ezXUIX0IgExxc2gGeigRgYMDAgIHBwICBAQMDBgYDAwYGDAwGBgwMGBgwMBgYMDBgYMDAYGDAwICBwcCAgQEDAwYGAwMGBgwMGBgMDBgYMDAYGDAwYGDAwGBgwMCAgcHAKoCBAQMDBgYDAwYGDAwYGAwMGBgwMBgYMDBgYMDAYGDAwICBAQODgQEDAwYGAwMGBgwMGBgMDBgYMDBgYDAwYGDAwGBgwMCAgQEDg4EBAwMGBgMDBgYMDBgYDAwYGDAwYGAwMGBgwMBgYMDAgIEBA4OBAQMDBgYMDAYGDAwYGAwMGBgwMGBgMDBgYMDAgIHBwICBAQODgQEDAwYGDAwGBgwMGBgMDBgYMDBgYDAwYGDAwICBwcCAgQEDg4EBAwMGBgwMBgYMDBgYMDAYGDAwYGAwMGBgwMCAgcHAgIEBA4OBVQADAwYGDAwGBgwMGBgwMBgYMDBwswpdT2IN+to/AAAAAElFTkSuQmCC';

async function held(engine) {
  const browser = await engine.launch({ headless: true, ...(engine === chromium && process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(60_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await seedThread(page, ['wait1', 'wait2']);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor();
    await page.locator('.thread [data-msg="wait2"]').waitFor({ state: 'attached' });

    // Hold the view in the middle of the drawn thread, with a final reply cut by its top, then
    // sample every frame from here on.
    await page.evaluate(() => {
      const t = document.querySelector('.thread');
      t.scrollTop = Math.round((t.scrollHeight - t.clientHeight) / 2);
      const box = t.getBoundingClientRect();
      const reply = [...t.querySelectorAll('[data-msg$="#0"]')].find((m) => m.getBoundingClientRect().top > box.top);
      t.scrollTop += Math.round(reply.getBoundingClientRect().top - box.top) + 20;
    });
    await page.waitForTimeout(500);
    await page.evaluate(() => {
      const t = document.querySelector('.thread');
      const topVisible = () => {
        const box = t.getBoundingClientRect();
        for (const m of t.querySelectorAll('[data-msg]')) {
          const r = m.getBoundingClientRect();
          if (r.bottom > box.top + 1) return { key: m.dataset.msg, text: m.textContent.slice(0, 160), offset: r.top - box.top };
        }
        return null;
      };
      window.__frames = [];
      window.__sampling = true;
      // Read each frame as painted: a task posted from requestAnimationFrame runs after that
      // frame's layout, ResizeObserver callbacks and paint, which a read inside the callback precedes.
      const after = new MessageChannel();
      after.port1.onmessage = () => {
        if (!window.__sampling) return;
        window.__frames.push(topVisible());
        requestAnimationFrame(tick);
      };
      const tick = () => after.port2.postMessage(0);
      requestAnimationFrame(tick);
    });

    const record = (event) => recordIn(page, event);
    await page.waitForFunction(() => window.__frames.length > 0);
    const anchor = await page.evaluate(() => window.__frames[0].key);
    assert.match(anchor, /^q\d+#0$/, 'the view holds a seeded reply');
    const turn = anchor.split('#')[0];
    const replyAt = 1_001 + Number(turn.slice(1)) * 10;
    const above = Number(turn.slice(1)) - 3;
    const below = above + 12;
    const note = async (turn, n, text, at = Date.now()) => {
      await record({ type: 'reply', id: turn, at, file: `${turn}.${n}.md`, seq: n, is_final: false, text });
      await page.locator('.thread', { hasText: text.split('\n')[0] }).waitFor({ state: 'attached' });
    };
    const updates = [
      async (n) => { const id = `post${n}`; await record({ type: 'posted', id, at: Date.now(), file: `${id}.md`, text: `A post while you read, ${n}.` }); await page.locator(`.thread [data-msg^="${id}#"]`).waitFor({ state: 'attached' }); },
      (n) => note('wait1', n, `Progress note ${n}`),
      async (n) => { const id = `pic${n}`; await record({ type: 'posted', id, at: Date.now(), file: `${id}.md`, text: `![shot](data:image/png;base64,${PNG})` }); await page.locator(`.thread [data-msg^="${id}#"] img`).waitFor({ state: 'attached' }); },
      (n) => note(`q${above}`, n, `A late note above the view, ${n}.\n\n${n === 10 ? `![wide](data:image/png;base64,${WIDE})` : 'With a second paragraph.'}`),
      (n) => note(`q${below}`, n, `A late note below the view, ${n}.`),
      // The first one is found in the same poll as the reply in view, so it shares its time.
      (n) => note(turn, n, `A late note on the reply in view, ${n}.`, n === 6 ? replyAt : Date.now()),
    ];
    for (let n = 1; n <= 20; n++) {
      await page.evaluate((n) => window.__frames.push({ update: n }), n);
      await updates[(n - 1) % updates.length](n);
      await page.waitForTimeout(120);
    }
    await page.waitForTimeout(500);
    const frames = await page.evaluate(() => { window.__sampling = false; return window.__frames; });
    const first = frames.find((f) => f && !f.update);
    assert.ok(first, 'a message was in view');
    let update = 0;
    const moved = [];
    for (const f of frames) {
      if (f?.update) update = f.update;
      else if (!f || f.text !== first.text || Math.abs(f.offset - first.offset) > 1) moved.push({ update, f });
    }
    const sampled = frames.filter((f) => !f?.update).length;
    console.log(`${engine.name()}: held at ${first.key} (${first.offset.toFixed(1)}px) over ${sampled} frames; ${moved.length} moved`);
    const seen = new Set();
    for (const m of moved) {
      const line = `  after update ${m.update}: ${JSON.stringify(m.f && { key: m.f.key, offset: Math.round(m.f.offset) })}`;
      if (!seen.has(line) && seen.size < 10) { seen.add(line); console.log(line); }
    }

    // A reader at the very top stays there when what sits above the turns grows.
    await page.evaluate(() => { document.querySelector('.thread').scrollTop = 0; });
    await page.waitForTimeout(300);
    await page.evaluate(async () => {
      const { state, render } = await import('/src/app.ts');
      state.notice = 'A notice above the turns, long enough to wrap onto a second line. '.repeat(4);
      render();
    });
    // The thread draws it once its scroll has been still for a moment, not in the next frame.
    await page.locator('.thread .notice').waitFor({ state: 'attached' });
    await page.waitForTimeout(300);
    const top = await page.evaluate(() => {
      const t = document.querySelector('.thread');
      const n = t.querySelector('.notice');
      return { scrollTop: t.scrollTop, noticeShown: !!n && n.getBoundingClientRect().top >= t.getBoundingClientRect().top - 1 };
    });
    console.log(`${engine.name()}: at the top, a notice appears: ${JSON.stringify(top)}`);

    // Just below the top, after a redraw has kept the reader's place, opening Project details
    // leaves the summary where it was, so what it reveals shows below it.
    await page.evaluate(async () => {
      const { state, render } = await import('/src/app.ts');
      state.notice = null;
      render();
    });
    await page.locator('.thread .notice').waitFor({ state: 'detached' });
    await page.evaluate(async () => {
      const t = document.querySelector('.thread');
      const details = t.querySelector('details.project-facts');
      if (details.open) details.querySelector('summary').click();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      t.scrollTop = 20;
    });
    await page.waitForTimeout(300);
    await record({ type: 'posted', id: 'details-redraw', at: Date.now(), file: 'details-redraw.md', text: 'A redraw before opening the details.' });
    await page.locator('.thread [data-msg^="details-redraw#"]').waitFor({ state: 'attached' });
    await page.waitForTimeout(300);
    const summaryAt = () => page.evaluate(() => {
      const t = document.querySelector('.thread');
      return Math.round(t.querySelector('details.project-facts > summary').getBoundingClientRect().top - t.getBoundingClientRect().top);
    });
    const shut = await summaryAt();
    await page.locator('.thread details.project-facts > summary').click();
    await page.waitForTimeout(500);
    const opened = await summaryAt();
    const details = { shut, opened, open: await page.evaluate(() => document.querySelector('.thread details.project-facts').open) };
    console.log(`${engine.name()}: opening Project details: ${JSON.stringify(details)}`);
    assert.deepEqual(errors, []);
    return { moved: moved.length, leftTop: top.scrollTop !== 0 || !top.noticeShown, details: !details.open || Math.abs(details.opened - details.shut) > 1 };
  } finally {
    await browser.close();
  }
}

const failures = [];
for (const engine of [chromium, webkit]) {
  const { moved, leftTop, details } = await held(engine);
  if (moved) failures.push(`${engine.name()}: the top visible message moved in ${moved} frames`);
  if (leftTop) failures.push(`${engine.name()}: a reader at the top was moved off it`);
  if (details) failures.push(`${engine.name()}: opening Project details moved it`);
}
assert.deepEqual(failures, [], failures.join('\n'));
console.log('thread hold check passed');
