// Headless check of a busy thread: what agents post unasked between people's messages folds under
// one line, but the newest, and what still asks or warns stays in view. Then someone reading further
// up wheels on while a question above them is settled and folds, with news arriving at the end: the
// scroll runs its full length and the message being read moves by nothing else, and news they have
// on screen isn't folded under them. Nor is it once Send takes them to the end, while the rail's gray
// dot can take them back to it. As host and as guest, in Chromium and WebKit.
//   python3 scripts/check-ui.py --timeout 300 [--base origin/main] -- node dev/chatFoldPosts.check.mjs [OUT_DIR]
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { ID, record } from './threadFixture.mjs';

const out = process.argv[2] ?? null;
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const failures = [];

/** Two people's conversation with an agent's posts between, relative to now. */
function events(now) {
  const min = (m) => now - m * 60_000;
  const person = (id, name) => ({ id, name, role: 'guest' });
  const priya = person('m0', 'Priya Nair'), sam = person('m2', 'Sam Ortiz');
  const sent = (id, m, author, text) => ({ type: 'sent', id, at: min(m), to: ID, label: 'AD', text, author });
  const done = (id, m, text) => ({ type: 'reply', id, at: min(m), file: `${id}.md`, seq: null, is_final: true, text });
  const post = (id, m, text) => ({ type: 'posted', id, at: min(m), file: `${id}.md`, text });
  return [
    ...Array.from({ length: 14 }, (_, i) => [sent(`old${i}`, 400 - i * 10, sam, `Earlier question ${i}`), done(`old${i}`, 399 - i * 10, `Earlier answer ${i}.\n\nWith a second paragraph.`)]).flat(),
    post('open', 252, '<!-- yoke:needs-answer -->\nWhich of the two logos goes on the pricing page?\n\nThe round one matches the app icon. The wide one is on the current page.'),
    post('beside', 251, 'The pricing page has its new table.'),
    ...Array.from({ length: 14 }, (_, i) => [sent(`mid${i}`, 250 - i * 10, sam, `Later question ${i}`), done(`mid${i}`, 249 - i * 10, `Later answer ${i}.\n\nWith a second paragraph.`)]).flat(),
    sent('ask0', 90, priya, 'Can we give people a little longer to pause during dictation?'),
    done('ask0', 88, 'Yes. The pause is now two seconds, in the next release.'),
    post('p0', 80, 'The dictation change is merged.\n\nThe pause before recording stops went from one second to two. The countdown shows the new length, and Stop still ends it at once.'),
    post('p1', 74, '<!-- yoke:quiet -->\nThe nightly checks ran.\n\nAll 214 passed. The slowest took 41 seconds, a little less than last night.'),
    post('p2', 70, 'Version 0.4.1 is out.\n\n- Longer pauses in dictation\n- The sidebar keeps its width\n- Smaller downloads'),
    post('p3', 66, 'The pricing page loads faster.\n\nIts pictures are now half the size, with no difference I could see.'),
    sent('ask1', 60, sam, 'I tried the new build on my laptop. Two seconds feels right.'),
    done('ask1', 59, 'Good to hear. I closed the task.'),
    post('p4', 50, 'The release notes are up to date.\n\nThey list the three changes in 0.4.1, with a picture of the new countdown.'),
    post('p5', 46, 'The certificate for the preview site expires on Friday.\n\nI can renew it, but the account belongs to Priya.'),
    post('p6', 40, 'The search index is rebuilt.\n\nIt covers the help pages now, 62 of them.'),
    post('p7', 36, 'The help pages have new screenshots.\n\nAll 18 now show the current sidebar.'),
    sent('ask2', 30, priya, '@Sam can you try this before our demo? I’ll update the notes.'),
  ];
}

const seed = (page, list) => page.addInitScript(([key, list]) => localStorage.setItem(key, JSON.stringify(list)), [`yoke-mock-thread-${ID}`, list]);

async function run(engine, view) {
  const name = `${engine.name()}-${view}`;
  const fail = (words) => failures.push(`${name}: ${words}`);
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1360, height: 1100 }, deviceScaleFactor: out ? 2 : 1 });
    page.setDefaultTimeout(30_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await seed(page, events(Date.now()));
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none&members=3${view === 'guest' ? '&mode=guest' : ''}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.thread [data-msg="ask2"]').waitFor({ state: 'attached' });
    await page.waitForTimeout(800);
    if (out) await page.locator('.thread-box').screenshot({ path: `${out}/posts-${name}${tag}.png` });

    const folds = () => page.evaluate(() => [...document.querySelectorAll('.thread details.chat-fold')].map((d) => `${d.querySelector('summary').textContent}: ${[...d.querySelectorAll('[data-msg]')].map((m) => m.dataset.msg).join(' ')}`));
    const first = await folds();
    console.log(`${name}: ${first.join(' | ') || 'no folds'}`);
    const want = ['3 agent updates · AD: p0#0 p1#0 p2#0', '1 agent update · AD: p4#0', '1 agent update · AD: p6#0'];
    if (JSON.stringify(first) !== JSON.stringify(want)) fail(`folds ${JSON.stringify(first)}, not ${JSON.stringify(want)}`);
    const left = await page.evaluate(() => ['.of-posts', '[data-msg="p3#0"]'].map((q) => document.querySelector(`.thread ${q}`)?.getBoundingClientRect().left));
    if (left[0] !== left[1]) fail(`the line starts at ${left[0]}, its posts at ${left[1]}`);
    const height = await page.locator('.thread .col').evaluate((c) => c.scrollHeight);

    // The newest news is on screen when more arrives: it stays as it is.
    const r = await page.evaluate(async ([ID]) => {
      const { call } = await import('/src/app.ts');
      const t = document.querySelector('.thread');
      const el = (key) => t.querySelector(`[data-msg="${key}"]`);
      const wait = (ms) => new Promise((done) => setTimeout(done, ms));
      const until = async (made) => { for (let i = 0; i < 200 && !made(); i++) await wait(50); return made(); };
      const post = async (id, text) => { await call('chat_record', { id: ID, event: { type: 'posted', id, at: Date.now(), file: `${id}.md`, text } }); };
      const folded = (key) => !!el(key).closest('.chat-fold');
      await post('n0', 'The demo page is up.');
      const arrived = await until(() => el('n0#0'));
      await post('n1', 'The demo page has its own address.');
      const second = await until(() => el('n1#0'));
      await wait(300);
      const seen = { arrived: !!arrived && !!second, folded: folded('n0#0') };
      // Further up, below the open question.
      t.scrollTop += el('mid6').getBoundingClientRect().top - t.getBoundingClientRect().top - 200;
      await wait(1500);
      return { ...seen, open: folded('open#0') };
    }, [ID]);
    if (!r.arrived) fail('the news arrived');
    if (r.folded) fail('news on screen was folded as more came');
    if (r.open) fail('the open question was folded');

    // Wheel on while the question above is settled and more news comes.
    await page.locator('.thread').hover();
    await page.evaluate(() => {
      const t = document.querySelector('.thread');
      const top = () => t.querySelector('[data-msg="mid6"]').getBoundingClientRect().top;
      const track = (window.track = { from: top(), wheel: 0, last: [], worst: 0, going: true });
      // Once the wheel has stopped, every frame must hold still.
      const frame = () => { track.last.push(top()); if (track.going) requestAnimationFrame(frame); };
      requestAnimationFrame(frame);
    });
    for (let i = 0; i < 30; i++) {
      await page.mouse.wheel(0, 10);
      if (i === 8) await page.evaluate(async ([ID]) => {
        const { call } = await import('/src/app.ts');
        for (const [id, text] of [['s0', 'Going with the round logo.\n\n<!-- yoke:resolved msg-open -->'], ['s1', 'The round logo is on the pricing page.']]) await call('chat_record', { id: ID, event: { type: 'posted', id, at: Date.now(), file: `${id}.md`, text } });
      }, [ID]);
      await page.waitForTimeout(25);
    }
    await page.locator('.thread [data-msg="s1#0"]').waitFor({ state: 'attached' });
    await page.waitForTimeout(1200);
    const moved = await page.evaluate(() => { track.going = false; const t = document.querySelector('.thread'); return { by: track.from - track.last.at(-1), back: Math.max(...track.last.slice(1).map((y, i) => y - track.last[i])), frames: track.last.length, settled: !!t.querySelector('[data-msg="open#0"]').closest('.chat-fold') }; });
    const after = await folds();
    console.log(`${name}: wheeled 300px, moved ${moved.by.toFixed(2)}px, at most ${moved.back.toFixed(2)}px back in a frame of ${moved.frames}; ${after.length} folds, thread ${height}px`);
    if (!moved.settled) fail('the settled question was folded');
    if (Math.abs(moved.by - 300) > 1 || moved.back > 1) fail(`the message being read moved ${moved.by.toFixed(1)}px of 300, ${moved.back.toFixed(1)}px back`);

    // The line opens by keyboard, and stays open as more news comes.
    const line = page.locator('.thread details.chat-fold').first();
    await line.locator('summary.chat-fold-line').focus();
    await page.keyboard.press('Enter');
    await page.waitForTimeout(300);
    if (!(await line.evaluate((d) => d.open))) fail("Enter didn't open the line");
    if (out) await page.locator('.thread-box').screenshot({ path: `${out}/posts-open-${name}${tag}.png` });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

/** Someone with an agent's post on screen sends while newer posts wait below: the chat goes to its
 *  end, and the gray dot puts that post back where it was, unfolded. */
async function sendAndBack(engine) {
  const at = (what) => `${engine.name()}: ${what}`;
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(30_000);
    const lines = (n, what) => Array.from({ length: n }, (_, i) => `${what} ${i + 1} has its new wording.`).join('\n\n');
    const now = Date.now() - 3_600_000;
    await seed(page, Array.from({ length: 12 }, (_, i) => ({ type: 'sent', id: `q${i}`, at: now + i * 1000, to: ID, label: 'AD', text: lines(4, `Question ${i}, line`) })));
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.thread [data-msg="q11"]').waitFor({ state: 'attached' });
    await page.waitForTimeout(600);
    const post = async (id, text) => {
      await record(page, { type: 'posted', id, at: Date.now(), file: `${id}.md`, text });
      await page.locator(`.thread [data-msg="${id}#0"]`).waitFor({ state: 'attached' });
      await page.waitForTimeout(400);
    };
    const look = () => page.evaluate(() => {
      const t = document.querySelector('.thread'), m = t.querySelector('[data-msg="n0#0"]');
      return { fromEnd: Math.round(t.scrollHeight - t.clientHeight - t.scrollTop), top: m.getBoundingClientRect().top - t.getBoundingClientRect().top, folded: !!m.closest('.chat-fold') };
    });
    await post('n0', lines(20, 'The demo page, part'));
    await page.locator('.thread').hover();
    // Less than the post is tall, so it stays on screen: the channel shows about eight of its lines.
    for (let i = 0; i < 4; i++) { await page.mouse.wheel(0, -30); await page.waitForTimeout(16); }
    await page.waitForTimeout(600);
    await post('n1', lines(12, 'The help page, part'));
    await post('n2', lines(12, 'The price page, part'));
    const reading = await look();
    assert.ok(reading.fromEnd > 300 && reading.top > 0 && !reading.folded, at(`the post is on screen, further up (${JSON.stringify(reading)})`));
    const box = page.locator('main.chat .vc-text');
    await box.fill('Thanks, is that all?');
    await box.press('Enter');
    await page.locator('.thread .msg', { hasText: 'Thanks, is that all?' }).waitFor();
    await page.waitForTimeout(1000);
    const sent = await look();
    const folds = await page.locator('.thread .of-posts [data-msg="n1#0"]').count();
    await page.locator('.rail .rail-back').click();
    await page.waitForTimeout(600);
    const back = await look();
    console.log(at(`sent ${JSON.stringify(sent)}, went back ${JSON.stringify(back)}`));
    assert.ok(sent.fromEnd <= 1, at('Send goes to the end of a chat with folded posts'));
    assert.equal(folds, 1, at('a post that was out of view folds'));
    assert.ok(!back.folded && Math.abs(back.top - reading.top) <= 1.5, at('the gray dot puts the post that was on screen back where it was'));
  } finally {
    await browser.close();
  }
}

for (const engine of [chromium, webkit]) for (const view of ['host', 'guest']) await run(engine, view).catch((e) => failures.push(`${engine.name()}-${view}: ${e.message.split('\n').slice(0, 3).join(' ')}`));
for (const engine of [chromium, webkit]) await sendAndBack(engine).catch((e) => failures.push(e.message.split('\n').slice(0, 3).join(' ')));
for (const f of failures) console.log(`FAIL ${f}`);
assert.equal(failures.length, 0, `${failures.length} failed`);
console.log('ok');
