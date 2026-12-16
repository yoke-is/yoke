// Headless check that a reader held mid-thread sees nothing move. 20 updates stream in: new
// posts, progress notes, pictures, notes on turns above the view (one with a picture WebKit
// sizes late) and below it, and notes on the turn of the reply at the top of the view, which
// renumber its replies. Every painted frame records the top visible message and its offset;
// that message, known by its text, must stay within 1px of where it was at every frame. Then a
// reader at the very top must stay there as a notice appears above the turns. Runs in Chromium
// and in WebKit, the engine of the Mac app's window.
//   python3 scripts/check-ui.py --timeout 300 -- node dev/threadHold.check.mjs
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const ID = '01SEEDLOCAL';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
// 320×160, so a picture above the view takes real height once it is decoded.
const WIDE = 'iVBORw0KGgoAAAANSUhEUgAAAUAAAACgCAIAAADywSLLAAABaElEQVR42u3TwQkAAAgDsY7ezXUIX0IgExxc2gGeigRgYMDAgIHBwICBAQMDBgYDAwYGDAwGBgwMGBgwMBgYMDBgYMDAYGDAwICBwcCAgQEDAwYGAwMGBgwMGBgMDBgYMDAYGDAwYGDAwGBgwMCAgcHAKoCBAQMDBgYDAwYGDAwYGAwMGBgwMBgYMDBgYMDAYGDAwICBAQODgQEDAwYGAwMGBgwMGBgMDBgYMDBgYDAwYGDAwGBgwMCAgQEDg4EBAwMGBgMDBgYMDBgYDAwYGDAwYGAwMGBgwMBgYMDAgIEBA4OBAQMDBgYMDAYGDAwYGAwMGBgwMGBgMDBgYMDAgIHBwICBAQODgQEDAwYGDAwGBgwMGBgMDBgYMDBgYDAwYGDAwICBwcCAgQEDg4EBAwMGBgwMBgYMDBgYMDAYGDAwYGAwMGBgwMCAgcHAgIEBA4OBVQADAwYGDAwGBgwMGBgwMBgYMDBwswpdT2IN+to/AAAAAElFTkSuQmCC';
const seeded = [
  ...Array.from({ length: 150 }, (_, i) => [
    { type: 'sent', id: `q${i}`, at: 1_000 + i * 10, to: ID, label: 'Concierge', text: `Question ${i}` },
    { type: 'reply', id: `q${i}`, at: 1_001 + i * 10, file: `q${i}.md`, seq: null, is_final: true, text: `Answer ${i}, first paragraph.\n\nAnswer ${i}, second paragraph.` },
  ]).flat(),
  ...['wait1', 'wait2'].map((id, i) => ({ type: 'sent', id, at: 3_000 + i, to: ID, label: 'Concierge', text: `Still waiting ${i}` })),
];

async function held(engine) {
  const browser = await engine.launch({ headless: true, ...(engine === chromium && process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(60_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(([key, events]) => {
      if (sessionStorage.getItem('seeded')) return;
      sessionStorage.setItem('seeded', '1');
      // The waiting questions are recent, so the app polls for their answers.
      localStorage.setItem(key, JSON.stringify(events.map((e) => (e.id.startsWith('wait') ? { ...e, at: Date.now() } : e))));
    }, [`yoke-mock-thread-${ID}`, seeded]);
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

    const record = (event) => page.evaluate(async ([id, event]) => { const { call } = await import('/src/app.ts'); await call('chat_record', { id, event }); }, [ID, event]);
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
    const top = await page.evaluate(async () => {
      const { state, render } = await import('/src/app.ts');
      state.notice = 'A notice above the turns, long enough to wrap onto a second line. '.repeat(4);
      render();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const t = document.querySelector('.thread');
      const n = t.querySelector('.notice');
      return { scrollTop: t.scrollTop, noticeShown: !!n && n.getBoundingClientRect().top >= t.getBoundingClientRect().top - 1 };
    });
    console.log(`${engine.name()}: at the top, a notice appears: ${JSON.stringify(top)}`);
    assert.deepEqual(errors, []);
    return { moved: moved.length, leftTop: top.scrollTop !== 0 || !top.noticeShown };
  } finally {
    await browser.close();
  }
}

const failures = [];
for (const engine of [chromium, webkit]) {
  const { moved, leftTop } = await held(engine);
  if (moved) failures.push(`${engine.name()}: the top visible message moved in ${moved} frames`);
  if (leftTop) failures.push(`${engine.name()}: a reader at the top was moved off it`);
}
assert.deepEqual(failures, [], failures.join('\n'));
console.log('thread hold check passed');
