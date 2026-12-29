// Headless check that a reader gliding up the chat (a trackpad's momentum, a smooth scroll) is
// left exactly where their scroll takes them, whatever arrives meanwhile: an agent's status line
// changing, a progress update, someone's new message, their own message, a reply. Each arrives
// mid-glide; every painted frame's scroll position is recorded, and the glide must run its full
// length without ever moving down. Messages that came in meanwhile wait behind a 'New messages'
// pill (a status line alone doesn't show it; a progress note drawn at the end may); pressing it goes to the end, and the rail's gray dot
// marks where the reader was, which takes them back. Runs in Chromium and WebKit.
//   python3 scripts/check-ui.py --timeout 400 [--base origin/main] -- node dev/chatStayPut.check.mjs [OUT_DIR]
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { ID, seedThread } from './threadFixture.mjs';

const out = process.argv[2] ?? null;
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const GLIDE = 1200;
const failures = [];

/** Each arrival, done in the page while the glide runs: it redraws the chat. */
const ARRIVALS = {
  // Every status read from here on says busy: the app reads it again by itself, which would undo a change to the last answer.
  'a status line': async (id) => {
    const { refreshProject } = await import('/src/app.ts');
    const tauri = window.__TAURI_INTERNALS__;
    const { invoke } = tauri;
    tauri.invoke = async (cmd, args, ...rest) => {
      const answer = await invoke(cmd, args, ...rest);
      if (cmd === 'kitchen_status' && args.id === id) answer.agents.find((a) => a.role === 'sous').state = 'busy';
      return answer;
    };
    await refreshProject(id);
  },
  'a progress update': async (id) => { const { call } = await import('/src/app.ts'); await call('chat_record', { id, event: { type: 'reply', id: 'w1', at: Date.now(), file: 'w1.1.md', seq: 1, is_final: false, text: 'Looking into it now.' } }); },
  "someone's new message": async (id) => { const { call } = await import('/src/app.ts'); await call('chat_record', { id, event: { type: 'posted', id: 'post1', at: Date.now(), file: 'post1.md', text: 'A post while you read.' } }); },
  'their own message': async (id) => { const { call } = await import('/src/app.ts'); await call('chat_record', { id, event: { type: 'sent', id: 'mine1', at: Date.now(), to: id, label: 'Concierge', text: 'A question of mine from up here' } }); },
  'a reply': async (id) => { const { call } = await import('/src/app.ts'); await call('chat_record', { id, event: { type: 'reply', id: 'w1', at: Date.now(), file: 'w1.md', seq: null, is_final: true, text: 'The answer, at last.' } }); },
};
const shows = { 'a status line': 'has it and is busy', 'a progress update': 'See progress', "someone's new message": 'A post while you read.', 'their own message': 'A question of mine from up here', 'a reply': '1 reply' };

async function run(engine) {
  const name = engine.name();
  const browser = await engine.launch({ headless: true, ...(engine === chromium && process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(30_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await seedThread(page, ['w1']);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor();
    await page.locator('.thread [data-msg="q149#0"]').waitFor({ state: 'attached' });
    await page.waitForTimeout(1000);
    const pill = page.locator('.chat-new-messages');
    const place = () => page.evaluate(() => {
      const t = document.querySelector('.thread');
      const box = t.getBoundingClientRect();
      const m = [...t.querySelectorAll('[data-msg]')].find((m) => m.getBoundingClientRect().bottom > box.top + 1);
      return { top: Math.round(t.scrollTop), fromEnd: Math.round(t.scrollHeight - t.scrollTop - t.clientHeight), msg: m?.dataset.msg, offset: m ? Math.round(m.getBoundingClientRect().top - box.top) : null };
    });

    for (const [kind, arrive] of Object.entries(ARRIVALS)) {
      const at = `${name}, ${kind}`;
      // Start well up the thread, still, then glide further up; the arrival lands five frames in.
      const r = await page.evaluate(async ([id, glide, arrive]) => {
        const t = document.querySelector('.thread');
        const frame = () => new Promise((r) => requestAnimationFrame(r));
        t.scrollTop = t.scrollHeight - t.clientHeight - 3000;
        // Long enough for the chat to draw the rest of its page above the reader first.
        for (let i = 0; i < 60; i++) await frame();
        const start = t.scrollTop;
        t.scrollBy({ top: -glide, behavior: 'smooth' });
        const tops = [];
        let arrived = null;
        for (let i = 0; i < 90; i++) {
          await frame();
          tops.push(t.scrollTop);
          if (i === 4) arrived = (0, eval)(`(${arrive})`)(id);
        }
        await arrived;
        for (let i = 0; i < 30; i++) { await frame(); tops.push(t.scrollTop); }
        const down = tops.findIndex((v, i) => i > 0 && v > tops[i - 1] + 1);
        return { start, end: t.scrollTop, moved: start - t.scrollTop, down: down < 0 ? null : { frame: down, from: tops[down - 1], to: tops[down] } };
      }, [ID, GLIDE, arrive.toString()]);
      const drawn = await page.locator('.thread', { hasText: shows[kind] }).waitFor({ state: 'attached', timeout: 5000 }).then(() => true, () => false);
      console.log(`${at}: glided ${Math.round(r.moved)}px of ${GLIDE}${r.down ? `; pulled down at frame ${r.down.frame}, ${Math.round(r.down.from)} -> ${Math.round(r.down.to)}` : ''}; pill ${await pill.isVisible() ? 'shown' : 'hidden'}`);
      if (!drawn) failures.push(`${at}: '${shows[kind]}' never appeared`);
      if (r.down) failures.push(`${at}: the view moved down at frame ${r.down.frame}`);
      if (Math.abs(r.moved - GLIDE) > 2) failures.push(`${at}: the glide stopped after ${Math.round(r.moved)}px of ${GLIDE}`);
      const wantPill = kind !== 'a status line';
      if (kind !== 'a progress update' && (await pill.isVisible()) !== wantPill) failures.push(`${at}: the New messages pill is ${wantPill ? 'missing' : 'shown with no new message'}`);
    }
    if (out) await page.locator('.thread-box').screenshot({ path: `${out}/stay-put-${name}${tag}.png` });

    // The pill goes to the end and leaves the gray dot at the reading place, which goes back there.
    if (await pill.isVisible()) {
      const look = await pill.evaluate((b) => { const s = getComputedStyle(b); return { color: s.color, background: s.backgroundColor, radius: s.borderTopLeftRadius, text: b.textContent }; });
      console.log(`${name}: pill ${JSON.stringify(look)}`);
      assert.equal(look.text, 'New messages');
      assert.ok(!/rgb\(2[0-9]{2}, [0-9]{1,2}, [0-9]{1,2}\)/.test(look.background) && !/rgb\(2[0-9]{2}, [0-9]{1,2}, [0-9]{1,2}\)/.test(look.color), `the pill isn't red (${look.color} on ${look.background})`);
      const reading = await place();
      await pill.click();
      await page.waitForTimeout(400);
      // After a slow redraw the view moves only once the page is still: over a second later on a busy Mac.
      let end = await place();
      for (const until = Date.now() + 5000; end.fromEnd > 1 && Date.now() < until; end = await place()) await page.waitForTimeout(50);
      const dot = page.locator('.rail .rail-back');
      console.log(`${name}: pressed New messages from ${JSON.stringify(reading)}: now ${end.fromEnd}px from the end; dot ${await dot.count()}`);
      assert.ok(end.fromEnd <= 1, `${name}: New messages left the view ${end.fromEnd}px above the end`);
      if (await pill.isVisible()) failures.push(`${name}: the pill stayed after going to the end`);
      await dot.waitFor();
      const y = await dot.evaluate((d) => d.getBoundingClientRect().top + d.offsetHeight / 2 - d.closest('.rail').getBoundingClientRect().top);
      const expectY = await page.evaluate((key) => { const t = document.querySelector('.thread'); return (t.querySelector(`[data-msg="${CSS.escape(key)}"]`).offsetTop / t.scrollHeight) * t.clientHeight; }, reading.msg);
      if (Math.abs(y - expectY) > 2) failures.push(`${name}: the gray dot is at ${y}px, not at the message being read (${expectY}px)`);
      if (out) await page.locator('.thread-box').screenshot({ path: `${out}/new-messages-dot-${name}${tag}.png` });
      await dot.click();
      await page.waitForTimeout(300);
      const back = await place();
      console.log(`${name}: the dot took the reader back to ${JSON.stringify(back)}`);
      if (back.msg !== reading.msg || Math.abs(back.offset - reading.offset) > 1) failures.push(`${name}: the dot took the reader to ${back.msg} at ${back.offset}px, not ${reading.msg} at ${reading.offset}px`);
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

for (const engine of [chromium, webkit]) await run(engine);
assert.deepEqual(failures, [], failures.join('\n'));
console.log('chat stay-put check passed');
