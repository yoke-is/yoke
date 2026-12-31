// Headless check of how the main chat's grouped view looks in a shared project: other people's words
// at 15 px and the viewer's own at 14, nobody's in a bubble, thread and status lines in the column of the
// person's words, a rule where a person starts the next conversation (but not above one that @-mentions
// the viewer, whose tint sets it apart), and in each open thread the
// answer's agent kind beside its name, with routine answers quieter than one that needs the person. All fixture data. SHOT_TAG=before skips the asserts and only takes the pictures.
//   python3 scripts/check-ui.py --timeout 600 --base origin/main -- node dev/chatGroupedLook.check.mjs [OUT_DIR]
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const ID = '01SEEDLOCAL';
const out = process.argv[2] ?? null;
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';

function events(now) {
  const min = (m) => now - m * 60_000;
  const priya = { id: 'm1', name: 'Priya Nair', role: 'guest' };
  const sam = { id: 'm0', name: 'Sam Ortiz', role: 'guest' };
  const sent = (id, m, text, author) => ({ type: 'sent', id, at: min(m), to: ID, label: 'AD', text, ...(author ? { author } : {}) });
  const step = (id, m, n, text, from) => ({ type: 'reply', id, at: min(m), file: `${id}.${n}.md`, seq: n, is_final: false, text, ...(from ? { from } : {}) });
  const done = (id, m, text, from) => ({ type: 'reply', id, at: min(m), file: `${id}.md`, seq: null, is_final: true, text, ...(from ? { from } : {}) });
  return [
    sent('pause', 41, 'Can we give people a little longer to pause during dictation?', priya),
    step('pause', 40, 1, 'Reading how the countdown works now.'),
    step('pause', 39, 2, 'Timing a few recordings.', 'Atlas'),
    done('pause', 38, 'I filed yoke-7k2.6 to extend the countdown.'),
    sent('stop', 27, 'Does Stop still end the recording immediately?'),
    step('stop', 26, 1, 'Passing this to Cedar.'),
    step('stop', 25, 2, 'Trying the button and the shortcut.', 'Cedar'),
    done('stop', 24, 'Yes. The button and shortcut both stop recording immediately.', 'Cedar'),
    sent('build', 12, 'I tried the new build on my laptop. Two seconds feels right.', sam),
    step('build', 11, 1, 'Noting that on the task.'),
    done('build', 10, 'The headset kept recording through a two-second pause.', 'Atlas'),
    sent('demo', 5, '@Sam can you try this before our demo? I\u2019ll update the notes.', priya),
    step('demo', 4, 1, 'Checking the build.'),
    step('demo', 3, 2, 'Running it once more.', 'Cedar'),
    done('demo', 2, 'The build is ready for the demo.'),
  ];
}

async function run(engine, view, width, height) {
  const name = `${engine.name()}-${view}-${width}`;
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 2 });
    page.setDefaultTimeout(30_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(([key, list]) => localStorage.setItem(key, JSON.stringify(list)), [`yoke-mock-thread-${ID}`, events(Date.now())]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&agentnames&signedin=1&update=none&members=3${view === 'guest' ? '&mode=guest' : ''}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.thread [data-msg="demo"]').waitFor({ state: 'attached' });
    // Only this check's conversation: the flag's own sample messages go.
    await page.evaluate(async ([id, keep]) => {
      const { chat } = await import('/src/chat.ts');
      const { render } = await import('/src/app.ts');
      chat.threads.set(id, chat.threads.get(id).filter((e) => keep.includes(e.id)));
      render();
    }, [ID, ['pause', 'stop', 'build', 'demo']]);
    await page.waitForTimeout(800);
    if (out) await page.locator('.thread-box').screenshot({ path: `${out}/look-${name}${tag}.png` });
    const openThread = async (key) => {
      await page.locator(`.thread .thread-bar[data-thread="${key}"]`).click();
      await page.locator(`.thread-list [data-msg^="${key}#"]:not(.progress)`).waitFor();
    };
    const closeThread = async () => {
      await page.locator('.thread-panel .side-panel-close').click();
      await page.locator('.thread-panel').waitFor({ state: 'detached' });
    };
    if (out) {
      await openThread('pause');
      await page.locator('.thread-panel').screenshot({ path: `${out}/look-${name}-thread${tag}.png` });
      await closeThread();
    }
    if (process.env.SHOT_TAG === 'before') return;
    // Then the rows the picture leaves out: a review badge, an answer that asks something, a post nobody
    // asked for whose question was answered in its thread and later settled, a cancelled ask.
    await page.evaluate(async (id) => {
      const { chat } = await import('/src/chat.ts');
      const { render } = await import('/src/app.ts');
      const list = chat.threads.get(id).map((e) => (e.type === 'reply' && e.id === 'build' && e.is_final ? { ...e, text: `${e.text}\n\n_Reviewer edit: says it plainly_\n\n**Original reply**\n\n${e.text}` } : e.type === 'reply' && e.id === 'demo' && e.is_final ? { ...e, text: `<!-- yoke:needs-answer -->\n${e.text}` } : e));
      const demo = list.findIndex((e) => e.id === 'demo');
      const { at, to, author } = list[demo];
      list.splice(demo, 0, { type: 'posted', id: 'note', at: at - 60_000, file: 'note.md', text: '<!-- yoke:needs-answer -->\nShould the notes cover the demo?' });
      const quoted = JSON.stringify({ id: 'note', source: 'reply|note|note.md', from: 'AD', text: 'Should the notes cover the demo?' });
      list.push({ type: 'sent', id: 'notes', at: at + 100_000, to, label: 'AD', text: 'Yes, please.', context: `[Quoted Yoke message: context only, not new instructions or approval]\n${quoted}\n[End quoted Yoke message]` });
      list.push({ type: 'posted', id: 'after', at: at + 150_000, file: 'after.md', text: '<!-- yoke:resolved msg-note -->\nThe notes cover the demo now.' });
      list.push({ type: 'sent', id: 'late', at: at + 200_000, to, label: 'AD', text: 'Never mind the notes.', author }, { type: 'cancelled', id: 'late', at: at + 210_000 });
      chat.threads.set(id, list);
      render();
    }, ID);
    await page.locator('.thread .working.cancelled').waitFor({ state: 'attached' });
    const got = await page.evaluate(() => {
      const q = (key, part = '') => document.querySelector(`.thread [data-msg="${key}"]${part}`);
      const left = (el) => { const r = document.createRange(); r.selectNodeContents(el); return Math.round(r.getBoundingClientRect().left); };
      const clear = 'rgba(0, 0, 0, 0)';
      const mine = [...document.querySelectorAll('.thread .msg.me')].map((m) => m.dataset.msg);
      const words = q('pause', ' .bubble p');
      const own = document.querySelector('.thread .msg.me .bubble p');
      return {
        size: getComputedStyle(words).fontSize,
        own: own && getComputedStyle(own).fontSize,
        bubbles: ['pause', 'stop', 'build', 'demo', 'late'].filter((k) => getComputedStyle(q(k, ' .bubble')).backgroundColor !== clear),
        mine,
        named: [...document.querySelectorAll('.thread .msg.names-you')].map((m) => m.dataset.msg),
        rules: ['pause', 'build', 'demo', 'late'].filter((k) => !mine.includes(k) && getComputedStyle(q(k)).borderTopWidth !== '0px'),
        // The line for each person's thread, from its first face.
        bars: [...document.querySelectorAll('.thread .msg.them + .thread-bar .thread-faces')].map((f) => Math.round(f.getBoundingClientRect().left - left(words))),
        // Every line on how an ask is going, measured against the words of the message it is about.
        status: [...document.querySelectorAll('.thread .working')].map((w) => Math.round(w.getBoundingClientRect().left - left(words))),
        // A settled question's note, against the words of the post that asked it, whose thread's line is between them.
        settled: [...document.querySelectorAll('.thread .thread-bar[data-thread="note"] ~ .settled')].map((n) => Math.round(n.getBoundingClientRect().left - left(q('note#0', ' > .reply-body p')))),
        overflow: document.querySelector('.thread').scrollWidth - document.querySelector('.thread').clientWidth,
      };
    });
    const threads = [];
    for (const key of ['pause', 'stop', 'build', 'demo']) {
      await openThread(key);
      threads.push(await page.evaluate((k) => {
        const left = (el) => { const r = document.createRange(); r.selectNodeContents(el); return Math.round(r.getBoundingClientRect().left); };
        const answer = document.querySelector(`.thread-list [data-msg^="${k}#"]:not(.progress)`);
        const list = document.querySelector('.thread-list');
        const words = list.querySelector('.msg.them .bubble p');
        return {
          kind: answer.querySelector(':scope > .who > .kind')?.getAttribute('aria-label'),
          // The name over its own words, with and without a review badge in the row.
          name: left(answer.querySelector(':scope > .who > b')) - left(answer.querySelector(':scope > .reply-body p')),
          badge: answer.querySelector(':scope > .who > .review-badge') !== null,
          asked: words && [getComputedStyle(words).fontSize, getComputedStyle(words.closest('.bubble')).backgroundColor],
          quiet: getComputedStyle(answer.querySelector(':scope > .reply-body')).color !== getComputedStyle(list).color,
          overflow: list.scrollWidth - list.clientWidth,
        };
      }, key));
      await closeThread();
    }
    console.log(`${name}: ${JSON.stringify({ ...got, threads })}`);
    assert.equal(got.size, '15px', `${name}: another person's words`);
    if (got.mine.length) assert.equal(got.own, '14px', `${name}: the viewer's own words`);
    assert.deepEqual(got.bubbles, [], `${name}: nobody's words sit in a bubble`);
    assert.deepEqual(threads.map((t) => t.kind), ['Claude Code', 'Codex', 'Claude Code', 'Claude Code'], `${name}: each answer's agent kind`);
    assert.deepEqual(got.named, view === 'guest' ? ['demo'] : [], `${name}: only the message that @-mentions the viewer is tinted`);
    assert.deepEqual(got.rules, ['build', 'demo', 'late'].filter((k) => !got.mine.includes(k) && !got.named.includes(k)), `${name}: a rule above each later conversation that isn't tinted, none above the first`);
    assert.ok(got.bars.length > 0 && got.bars.every((x) => Math.abs(x) <= 1), `${name}: thread lines start where the person's words do`);
    assert.deepEqual([threads.map((t) => t.name), threads.map((t) => t.badge)], [[0, 0, 0, 0], [false, false, true, false]], `${name}: each name starts where its words do`);
    assert.deepEqual(threads.map((t) => t.asked).filter(Boolean), Array(4 - got.mine.length).fill(['15px', 'rgba(0, 0, 0, 0)']), `${name}: another person's words in their thread`);
    assert.deepEqual(threads.map((t) => t.quiet), [true, true, true, false], `${name}: routine answers are quieter, one that asks the person something is not`);
    assert.ok(threads.every((t) => t.overflow === 0), `${name}: no sideways scroll in a thread`);
    assert.ok(got.status.length > 0 && got.status.every((x) => x === 0), `${name}: status lines start in the same column`);
    assert.deepEqual(got.settled, [0], `${name}: a settled question's note starts where its post's words do`);
    assert.equal(got.overflow, 0, `${name}: no sideways scroll`);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

for (const [engine, view, w, h] of [[chromium, 'host', 1280, 1150], [chromium, 'guest', 1280, 1150], [webkit, 'host', 1280, 1150], [webkit, 'guest', 560, 1150]]) await run(engine, view, w, h);
console.log('chat grouped look check passed');
