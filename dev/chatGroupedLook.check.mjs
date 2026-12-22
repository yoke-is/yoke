// Headless check of how the main chat's grouped view looks in a shared project: other people's words
// at 15 px with no bubble, the viewer's own still in one, each answer's agent kind beside its name,
// agents' lines in the column of the person's words, and a rule where a person starts the next
// conversation. All fixture data. SHOT_TAG=before skips the asserts and only takes the pictures.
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
    await page.locator('.thread [data-msg="demo#2"]').waitFor({ state: 'attached' });
    // Only this check's conversation: the flag's own sample messages go.
    await page.evaluate(async ([id, keep]) => {
      const { chat } = await import('/src/chat.ts');
      const { render } = await import('/src/app.ts');
      chat.threads.set(id, chat.threads.get(id).filter((e) => keep.includes(e.id)));
      render();
    }, [ID, ['pause', 'stop', 'build', 'demo']]);
    await page.waitForTimeout(800);
    if (out) await page.locator('.thread-box').screenshot({ path: `${out}/look-${name}${tag}.png` });
    if (process.env.SHOT_TAG === 'before') return;
    const got = await page.evaluate(() => {
      const q = (key, part = '') => document.querySelector(`.thread [data-msg="${key}"]${part}`);
      const left = (el) => { const r = document.createRange(); r.selectNodeContents(el); return Math.round(r.getBoundingClientRect().left); };
      const clear = 'rgba(0, 0, 0, 0)';
      const mine = [...document.querySelectorAll('.thread .msg.me')].map((m) => m.dataset.msg);
      const words = q('pause', ' .bubble p');
      return {
        size: getComputedStyle(words).fontSize,
        bubbles: ['pause', 'stop', 'build', 'demo'].filter((k) => getComputedStyle(q(k, ' .bubble')).backgroundColor !== clear),
        mine,
        kinds: [...document.querySelectorAll('.thread .under-ask:not(.progress) > .who > .kind')].map((k) => k.getAttribute('aria-label')),
        rules: ['pause', 'build', 'demo'].filter((k) => !mine.includes(k) && getComputedStyle(q(k)).borderTopWidth !== '0px'),
        column: [left(words) - document.querySelector('.thread details.chat-fold').getBoundingClientRect().left, left(words) - q('pause#2', ' > .who').getBoundingClientRect().left].map(Math.round),
        overflow: document.querySelector('.thread').scrollWidth - document.querySelector('.thread').clientWidth,
      };
    });
    console.log(`${name}: ${JSON.stringify(got)}`);
    assert.equal(got.size, '15px', `${name}: another person's words`);
    assert.deepEqual(got.bubbles, got.mine, `${name}: only the viewer's own messages sit in a bubble`);
    assert.deepEqual(got.kinds, ['Claude Code', 'Codex', 'Claude Code', 'Claude Code'], `${name}: each answer's agent kind`);
    assert.deepEqual(got.rules, ['build', 'demo'].filter((k) => !got.mine.includes(k)), `${name}: a rule above each later conversation, none above the first`);
    assert.deepEqual(got.column, [0, 0], `${name}: agents' lines start where the person's words do`);
    assert.equal(got.overflow, 0, `${name}: no sideways scroll`);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

for (const [engine, view, w, h] of [[chromium, 'host', 1280, 1150], [chromium, 'guest', 1280, 1150], [webkit, 'host', 1280, 1150], [webkit, 'guest', 560, 1150]]) await run(engine, view, w, h);
console.log('chat grouped look check passed');
