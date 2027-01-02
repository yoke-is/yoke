// python3 scripts/check-ui.py -- node dev/chatEarlierPicture.check.mjs
// Show earlier, pressed as an agent's post with a picture arrives below the message being read: the
// message stays where it is, within 1 px, in every frame until the picture is there and drawn. The
// picture's stand-in takes its height only once it is decoded, after the redraw. In Chromium and WebKit.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const ID = '01SEEDLOCAL';
const TURNS = 150;

async function run(engine) {
  const name = engine.name();
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(([ID, TURNS]) => {
      const text = 'A paragraph of the answer. '.repeat(8);
      // A question still waits for its answer in every turn, the oldest one drawn included.
      localStorage.setItem(`yoke-mock-thread-${ID}`, JSON.stringify(Array.from({ length: TURNS }, (_, i) => [
        // Questions, since plain news from an agent folds under one line.
        { type: 'posted', id: `q${i}`, at: 1_001 + i * 10, file: `q${i}.md`, text: `Post ${i}? ${text}` },
        { type: 'sent', id: `w${i}`, at: Date.now() - 3_600_000 + i, to: ID, label: 'Concierge', text: `Still waiting on ${i}` },
      ]).flat()));
    }, [ID, TURNS]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none&slowimages=600`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator(`.thread [data-msg="q${TURNS - 1}#0"]`).waitFor({ state: 'attached' });
    await page.waitForTimeout(1500);
    const r = await page.evaluate(async ([ID]) => {
      const [{ call }, { replaceThread }] = await Promise.all(['/src/app.ts', '/src/chat.ts'].map((m) => import(m)));
      const t = document.querySelector('.thread');
      t.scrollTop = 200;
      // Near the top the chat draws some earlier messages by itself: let those come first.
      await new Promise((r) => setTimeout(r, 1500));
      const c = document.createElement('canvas');
      c.width = 320; c.height = 200;
      c.getContext('2d').fillRect(0, 0, 320, 200);
      const view = t.getBoundingClientRect();
      const messages = [...t.querySelectorAll('[data-msg]')];
      const first = messages.findIndex((m) => m.getBoundingClientRect().top >= view.top);
      const reading = messages[first].dataset.msg;
      // A question a little below it, so near that its picture is fetched.
      const asked = messages.slice(first + 1).find((m) => /^w\d+/.test(m.dataset.msg)).dataset.msg.replace(/#.*/, '');
      // An answer would go in the question's thread, so it comes as a post, in its place in the history.
      // It asks for a look, since plain news right before another post folds, picture and all.
      const history = await call('chat_history', { id: ID });
      const near = history.findIndex((e) => e.id === asked);
      localStorage.setItem(`yoke-mock-thread-${ID}`, JSON.stringify(history.toSpliced(near + 1, 0, { type: 'posted', id: 'late', at: history[near].at, file: 'late.md', text: `Here it is, please look.\n\n![Picture](${c.toDataURL('image/png')})\n\nAnd more.` })));
      // The post is in, not drawn yet, when Show earlier is pressed: one redraw brings both.
      // Replaced whole, as the app reads on from the last line it has: it would take the newest message
      // for the new one and put the post after it, too far down for its picture to be fetched.
      replaceThread(ID, await call('chat_history', { id: ID }));
      const at = () => t.querySelector(`[data-msg="${reading}"]`).getBoundingClientRect().top;
      const turns = t.querySelectorAll('[data-msg]').length;
      const from = at();
      const moves = [];
      let going = true, frames = 0;
      const frame = () => { frames++; moves.push(at() - from); if (going) requestAnimationFrame(frame); };
      t.querySelector('.chat-earlier:not(.chat-later)').click();
      requestAnimationFrame(frame);
      const picture = () => t.querySelector(`[data-msg="late#0"] .message-image img`);
      const seen = [];
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 50));
        const img = picture();
        if (img) seen.push(`${img.closest('.message-image').className.includes('sized') ? 'stand-in' : 'picture'} ${Math.round(img.getBoundingClientRect().height)}px`);
      }
      going = false;
      return { reading, asked, below: picture() ? picture().getBoundingClientRect().top - at() : null, more: t.querySelectorAll('[data-msg]').length - turns, frames, seen: [...new Set(seen)], worst: Math.max(...moves.map(Math.abs)), end: moves.at(-1) };
    }, [ID]);
    console.log(`${name}: ${JSON.stringify(r)}`);
    assert.ok(r.more > 50, `${name}: earlier messages were drawn (${r.more})`);
    assert.ok(r.below > 0 && r.seen.includes('stand-in 200px') && r.seen.includes('picture 200px'), `${name}: the picture came below the message being read`);
    assert.ok(r.worst <= 1, `${name}: the message being read moved ${r.worst.toFixed(1)}px`);
    assert.deepEqual(errors, [], `${name}: no page errors`);
  } finally {
    await browser.close();
  }
}

const failures = [];
for (const engine of [chromium, webkit]) await run(engine).catch((e) => { console.log(`${engine.name()} FAILED: ${e.message.split('\n')[0]}`); failures.push(e); });
if (failures.length) throw failures[0];
console.log('ok');
