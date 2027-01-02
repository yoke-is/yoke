// Headless check that a reader who scrolled up the chat and stopped to read is never moved, by
// anything: someone's new message, a progress note, a reply, a reaction above them or on what they
// read, a picture above them that loads late, a redraw of the whole window, leaving the chat and
// coming back, or a click that puts focus or a selection in the thread. After each, the message at
// the top of the view must be the same one, within 2px of where it was. A reader at the very top
// stays at the top when something above the first turn grows. Runs in Chromium and
// WebKit. With an OUT_DIR it saves a shot of the thread after each arrival.
//   python3 scripts/check-ui.py --timeout 400 [--base origin/main] -- node dev/chatHoldStill.check.mjs [OUT_DIR]
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const ID = '01SEEDLOCAL';
const out = process.argv[2] ?? null;
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const SLOW_IMAGE_MS = 4000;
// A 1x1 WebP: its header names no size, so until its data arrives it stands in at 240x160.
const WEBP = 'UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==';
const PICTURED = 100;
const failures = [];

async function seed(page) {
  const events = [
    ...Array.from({ length: 150 }, (_, i) => [
      {
        // Questions, since plain news from an agent folds under one line.
        type: 'posted', id: `q${i}`, at: 1_001 + i * 10, file: `q${i}.md`,
        text: i === PICTURED
          ? `Question ${i}?\n\nAnswer ${i}, with a picture.\n\n![Late picture](data:image/webp;base64,${WEBP})\n\nAfter the picture.\n\nThe last paragraph.`
          : `Question ${i}?\n\nAnswer ${i}, first paragraph.\n\nAnswer ${i}, second paragraph.\n\nAnswer ${i}, third paragraph.`,
      },
    ]).flat(),
    { type: 'sent', id: 'w1', at: Date.now(), to: ID, label: 'Concierge', text: 'Still waiting 0' },
  ];
  await page.addInitScript(([key, events]) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem(key, JSON.stringify(events));
  }, [`yoke-mock-thread-${ID}`, events]);
}

const record = (page, event) => page.evaluate(async ([id, event]) => { const { call } = await import('/src/app.ts'); await call('chat_record', { id, event }); }, [ID, event]);

/** What the reader is reading: the first message that starts in the view (else the one the view
 *  starts inside), and how far its top sits below the view's top. With `msg`, where that one
 *  message is now. */
const place = (page, msg = null) => page.evaluate((msg) => {
  const t = document.querySelector('.thread');
  const box = t.getBoundingClientRect();
  const all = [...t.querySelectorAll('[data-msg]')];
  const m = msg ? t.querySelector(`[data-msg="${CSS.escape(msg)}"]`) : all.find((m) => { const r = m.getBoundingClientRect(); return r.top >= box.top - 0.5 && r.top < box.bottom; }) ?? all.find((m) => m.getBoundingClientRect().bottom > box.top + 1);
  return { msg: m?.dataset.msg, offset: m ? m.getBoundingClientRect().top - box.top : null, fromEnd: Math.round(t.scrollHeight - t.scrollTop - t.clientHeight) };
}, msg);

/** The seeded question a place is in: the reactions are aimed by it. */
function turnOf(at) {
  const n = Number(/^q(\d+)/.exec(at.msg ?? '')?.[1]);
  assert.ok(Number.isInteger(n), `the reader's place should be a seeded question or answer, not ${at.msg}`);
  return n;
}

/** Where a place is, for the log: its message and offset, or that none was found. */
const at = (p) => (p.msg ? `${p.msg} at ${p.offset.toFixed(1)}px` : 'no message in view');

/** Where the first message after message `key` starts below the view's top, and the view's height. */
const nextAfter = (page, key) => page.evaluate((key) => {
  const t = document.querySelector('.thread');
  const m = t.querySelector(`[data-msg="${CSS.escape(key)}"]`);
  const end = m.getBoundingClientRect().bottom;
  const n = [...t.querySelectorAll('[data-msg]')].find((x) => !x.contains(m) && x.getBoundingClientRect().top > end - 1);
  return n ? { top: Math.round(n.getBoundingClientRect().top - t.getBoundingClientRect().top), height: t.clientHeight } : null;
}, key);

/** Scroll the thread with the wheel, as a person does, and wait for it to settle. */
async function wheel(page, dy) {
  const box = await page.locator('.thread').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let left = Math.abs(dy); left > 0; left -= 200) await page.mouse.wheel(0, Math.sign(dy) * Math.min(200, left));
  await settle(page);
}

const settle = (page) => page.evaluate(async () => {
  const t = document.querySelector('.thread');
  const frame = () => new Promise((r) => requestAnimationFrame(r));
  for (let still = 0, last = t.scrollTop; still < 10; ) {
    await frame();
    still = t.scrollTop === last ? still + 1 : 0;
    last = t.scrollTop;
  }
});

async function run(engine) {
  const name = engine.name();
  const browser = await engine.launch({ headless: true, ...(engine === chromium && process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(30_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await seed(page);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none&slowimages=${SLOW_IMAGE_MS}`);
    await page.locator('html[data-mock-ready]').waitFor();
    await page.locator('.thread [data-msg="q149#0"]').waitFor({ state: 'attached' });
    await page.waitForTimeout(1000);
    await settle(page);

    /** Each thing that can happen while the reader reads, and how long to watch after it. */
    const steps = [
      ["someone's new message", 600, () => record(page, { type: 'posted', id: 'post1', at: Date.now(), file: 'post1.md', text: 'A post while you read.' })],
      ['a progress note', 600, () => record(page, { type: 'reply', id: 'w1', at: Date.now(), file: 'w1.1.md', seq: 1, is_final: false, text: 'Looking into it now.\n\nStill looking.' })],
      ['a reply', 600, () => record(page, { type: 'reply', id: 'w1', at: Date.now(), file: 'w1.md', seq: null, is_final: true, text: 'The answer, at last.\n\nWith a second paragraph.' })],
      ['a reaction above the view', 600, async () => { const n = turnOf(await place(page)) - 2; await record(page, { type: 'reaction', id: 'r1', at: Date.now(), target: `reply|q${n}|q${n}.md`, emoji: '👍', on: true, author: { name: 'atlas', role: 'agent' } }); }],
      ['a reaction on the message being read', 600, async () => { const n = turnOf(await place(page)); await record(page, { type: 'reaction', id: 'r2', at: Date.now(), target: `reply|q${n}|q${n}.md`, emoji: '✅', on: true, author: { name: 'atlas', role: 'agent' } }); }],
      ['a redraw of the whole window', 600, () => page.evaluate(async () => { const { render } = await import('/src/app.ts'); render(); })],
      ['leaving the chat and coming back', 600, () => page.evaluate(async () => { const { setView } = await import('/src/app.ts'); setView('board'); await new Promise((r) => setTimeout(r, 300)); setView('chat'); })],
      ['a message above the view growing in place, as a pill\'s state arrives', 600, () => page.evaluate(() => {
        const t = document.querySelector('.thread');
        const top = t.getBoundingClientRect().top;
        const p = [...t.querySelectorAll('[data-msg] p')].filter((p) => p.getBoundingClientRect().bottom < top - 20).at(-1);
        p.append(document.createElement('br'), 'A state that arrived late and took two more lines.', document.createElement('br'), 'The second of them.');
      })],
      ['focus in the composer', 400, () => page.locator('.composer-wrap .vc-text').first().focus()],
      ['a selection in the message being read, then a new message', 600, async () => {
        await page.evaluate(() => {
          const t = document.querySelector('.thread');
          const box = t.getBoundingClientRect();
          const p = [...t.querySelectorAll('[data-msg] p')].find((p) => p.getBoundingClientRect().top > box.top + 40);
          const r = document.createRange();
          r.selectNodeContents(p);
          getSelection().removeAllRanges();
          getSelection().addRange(r);
        });
        await record(page, { type: 'posted', id: 'post2', at: Date.now(), file: 'post2.md', text: 'Another post.' });
      }],
    ];

    // Read well up the thread, stopped.
    await wheel(page, -3000);
    for (const [kind, watch, act] of steps) {
      const before = await place(page);
      await act();
      await page.waitForTimeout(watch);
      await settle(page);
      const after = await place(page, before.msg);
      const drift = after.msg === before.msg ? Math.abs(after.offset - before.offset) : null;
      console.log(`${name}, ${kind}: ${at(before)} -> ${at(after)}`);
      if (!before.msg || drift === null || drift > 2) failures.push(`${name}, ${kind}: the view moved (${at(before)} became ${at(after)})`);
      if (out) await page.locator('.thread-box').screenshot({ path: `${out}/hold-still-${name}-${kind.replace(/\W+/g, '-')}${tag}.png` });
    }

    // A long message cut off at the top fills the upper half of the view, and grows inside
    // itself, below where the reader reads at the top: the text they read stays put, even though
    // the next message starts lower in the view.
    {
      const cut = await page.evaluate(() => {
        const t = document.querySelector('.thread');
        const top = t.getBoundingClientRect().top;
        const m = [...t.querySelectorAll('[data-msg]')].find((m) => m.getBoundingClientRect().bottom > top + 1 && m.querySelector('p'));
        const p = [...m.querySelectorAll('p')].at(-1);
        // Shown whole, as only an open question this tall is.
        m.querySelector('.clamp')?.classList.remove('clamp');
        for (let i = 0; i < 24; i++) {
          p.append(document.createElement('br'), `A long answer, line ${i}.`);
          if (i === 6) p.append(Object.assign(document.createElement('span'), { className: 'grows-here' }));
        }
        return m.dataset.msg;
      });
      // Put its top 200px above the view, and stop, so the place is read with it on screen.
      await page.waitForTimeout(400);
      await settle(page);
      const x = (await place(page, cut)).offset;
      await page.evaluate((dy) => { document.querySelector('.thread').scrollTop += dy; }, x + 200);
      await settle(page);
      await page.waitForTimeout(400);
      const before = await place(page, cut);
      const next = await nextAfter(page, cut);
      // The case needs the long message cut off at the top and the next one in the lower half.
      if (!(before.offset < 0) || next === null || next.top <= next.height / 2) failures.push(`${name}, growth inside a long message: not set up (${at(before)}, next message ${JSON.stringify(next)})`);
      const grew = await page.evaluate(() => {
        const here = document.querySelector('.thread .grows-here');
        here?.append(document.createElement('br'), 'A line that arrived late.', document.createElement('br'), 'And another.');
        return !!here;
      });
      if (!grew) failures.push(`${name}, growth inside a long message: a redraw took away the lines it added`);
      await page.waitForTimeout(600);
      await settle(page);
      const after = await place(page, cut);
      console.log(`${name}, growth inside a long message the view starts inside (next message ${next?.top}px down): ${at(before)} -> ${at(after)}`);
      if (!before.msg || Math.abs(after.offset - before.offset) > 2) failures.push(`${name}, growth inside a long message the view starts inside: the view moved (${at(before)} became ${at(after)})`);
    }

    // What came in waits behind the pill, which still goes to the end.
    const pill = page.locator('.chat-new-messages');
    if (!(await pill.isVisible())) failures.push(`${name}: no New messages pill after messages came in`);
    else {
      await pill.click();
      await page.waitForTimeout(400);
      const end = await place(page);
      if (end.fromEnd > 1) failures.push(`${name}: New messages left the view ${end.fromEnd}px above the end`);
    }
    // A picture that loads late as it comes into view at the top, while the reader reads below
    // it: it is fetched only once it shows, and until it arrives it stands in at 240x160.
    // From a fresh load, so the picture hasn't been fetched yet whatever happened above.
    await page.reload();
    await page.locator('html[data-mock-ready]').waitFor();
    await page.locator('.thread [data-msg="q149#0"]').waitFor({ state: 'attached' });
    await page.waitForTimeout(1000);
    await settle(page);
    await wheel(page, -3000);
    const picture = page.locator('.thread .message-image');
    await picture.waitFor({ state: 'attached' });
    const above = await picture.evaluate((m) => m.closest('.thread').getBoundingClientRect().top - m.getBoundingClientRect().bottom);
    // Bring its bottom 60px into the view.
    await wheel(page, -(above + 60));
    const before = await place(page);
    const loading = await page.locator('.thread .message-image.loading').count();
    if (out) await page.locator('.thread-box').screenshot({ path: `${out}/hold-still-${name}-picture-loading${tag}.png` });
    await page.waitForTimeout(SLOW_IMAGE_MS + 1000);
    await settle(page);
    const after = await place(page, before.msg);
    const loaded = await page.locator('.thread .message-image:not(.loading) img').count();
    console.log(`${name}, a picture at the top of the view loading late (${loading} loading, then ${loaded} loaded): ${at(before)} -> ${at(after)}`);
    if (!loading) failures.push(`${name}: the picture had loaded before the reader stopped, so its late arrival wasn't tested`);
    if (!loaded) failures.push(`${name}: the late picture never loaded`);
    if (!before.msg || after.msg !== before.msg || Math.abs(after.offset - before.offset) > 2) failures.push(`${name}, a picture at the top of the view loading late: the view moved (${at(before)} became ${at(after)})`);
    if (out) await page.locator('.thread-box').screenshot({ path: `${out}/hold-still-${name}-picture-loaded${tag}.png` });

    // A reader at the very top of the thread stays there, to see what is above the first turn,
    // when something there grows after they stopped (the notice or project details drawn late).
    await page.reload();
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.thread [data-msg="q149#0"]').waitFor({ state: 'attached' });
    await page.waitForTimeout(1000);
    await settle(page);
    for (let i = 0; i < 60 && (await page.evaluate(() => document.querySelector('.thread').scrollTop)) > 0; i++) await wheel(page, -4000);
    // Past the 150 ms a stopped reader's place is read after.
    await page.waitForTimeout(600);
    const top0 = await page.evaluate(() => document.querySelector('.thread').scrollTop);
    await page.evaluate(() => {
      const first = document.querySelector('.thread [data-msg]');
      first.before(Object.assign(document.createElement('div'), { className: 'late-above', style: 'height: 160px', textContent: 'Drawn late above the first turn.' }));
    });
    await page.waitForTimeout(600);
    await settle(page);
    const top1 = await page.evaluate(() => document.querySelector('.thread').scrollTop);
    console.log(`${name}, growth above the first turn with the reader at the very top: scrollTop ${top0} -> ${top1}`);
    if (top0 !== 0) failures.push(`${name}, growth above the first turn: not set up (the reader didn't reach the top, scrollTop ${top0})`);
    else if (top1 > 2) failures.push(`${name}, growth above the first turn with the reader at the very top: the view moved down ${top1}px`);
    if (out) await page.locator('.thread-box').screenshot({ path: `${out}/hold-still-${name}-very-top${tag}.png` });

    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

for (const engine of [chromium, webkit]) await run(engine);
assert.deepEqual(failures, [], failures.join('\n'));
console.log('chat hold-still check passed');
