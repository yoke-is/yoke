// Headless check of who speaks in the main chat: an agent's row has its backend's full mark at the
// size of a person's face, with the name and the words in the same columns as a person's, in the
// agents' green and square where a person is round. Every backend Yoke has a mark for, one it
// doesn't, a post nobody asked for, and an opened fold of updates. All fixture data.
// SHOT_TAG=before skips the asserts and only takes the pictures.
//   python3 scripts/check-ui.py --timeout 600 --base origin/main -- node dev/chatSpeakers.check.mjs [OUT_DIR]
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const ID = '01SEEDLOCAL';
const out = process.argv[2] ?? null;
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const KINDS = { Atlas: ['claude', 'Claude Code'], Cedar: ['codex', 'Codex'], Gale: ['gemini', 'Gemini'], Argo: ['antigravity', 'Antigravity'], Fjord: ['grok', 'Grok'], Newt: ['something-new', 'Agent'] };

function events(now) {
  const min = (m) => now - m * 60_000;
  const priya = { id: 'm1', name: 'Priya Nair', role: 'guest' };
  const sam = { id: 'm0', name: 'Sam Ortiz', role: 'guest' };
  const sent = (id, m, text, author) => ({ type: 'sent', id, at: min(m), to: ID, label: 'AD', text, ...(author ? { author } : {}) });
  const step = (id, m, n, text, from) => ({ type: 'reply', id, at: min(m), file: `${id}.${n}.md`, seq: n, is_final: false, text, from });
  const done = (id, m, text, from) => ({ type: 'reply', id, at: min(m), file: `${id}.md`, seq: null, is_final: true, text, from });
  return [
    sent('pause', 41, 'Can we give people a little longer to pause during dictation?', priya),
    step('pause', 40, 1, 'Reading how the countdown works now.', 'Atlas'),
    step('pause', 39, 2, 'Timing a few recordings.', 'Cedar'),
    done('pause', 38, 'Yes. I made the countdown two seconds longer.', 'Atlas'),
    sent('stop', 30, 'Does Stop still end the recording at once?', sam),
    done('stop', 29, 'Yes. The button and the shortcut both stop it.', 'Cedar'),
    { type: 'posted', id: 'note', at: min(27), file: 'note.md', text: 'The notes for the demo are up to date.' },
    sent('gem', 24, 'Is the headset covered?'),
    done('gem', 23, 'Yes, two of them.', 'Gale'),
    sent('anti', 20, 'And the laptop microphone?', priya),
    done('anti', 19, 'That works too.', 'Argo'),
    sent('grok', 16, 'What about a noisy room?', sam),
    done('grok', 15, 'It keeps up in a café.', 'Fjord'),
    sent('newt', 12, 'Can someone check the translations?', priya),
    done('newt', 11, 'All six are complete.', 'Newt'),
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
    await page.locator('.thread [data-msg="newt#0"]').waitFor({ state: 'attached' });
    await page.waitForTimeout(800);
    // This check's conversation alone, with an agent of every kind on the roster. Read back in the
    // same call, so the mock's next status can't take the roster away first.
    const draw = () => page.evaluate(async ([id, keep, kinds]) => {
      const { chat } = await import('/src/chat.ts');
      const { render, state } = await import('/src/app.ts');
      chat.threads.set(id, chat.threads.get(id).filter((e) => keep.includes(e.id)));
      const status = state.status.get(id);
      const others = status.agents.filter((a) => !(a.name in kinds));
      state.status.set(id, { ...status, agents: [...others, ...Object.entries(kinds).map(([n, [backend]]) => ({ name: n, role: 'eng', state: 'idle', active: null, backend }))] });
      render();
      document.querySelector('.thread details.chat-fold').open = true;
      const q = (key, part = '') => document.querySelector(`.thread [data-msg="${key}"]${part}`);
      const box = (el) => el?.getBoundingClientRect();
      const words = (el) => { const r = document.createRange(); r.selectNodeContents(el); return r.getBoundingClientRect(); };
      const row = (key, face, name, text) => {
        const m = box(q(key)), f = box(q(key, face)), n = q(key, name), w = q(key, text);
        if (!f) return null;
        const at = words(n);
        return {
          face: [f.width, f.height].map(Math.round), name: Math.round(at.left - f.right), words: Math.round(words(w).left - f.right),
          level: Math.round((f.top + f.bottom - at.top - at.bottom) / 2), below: Math.round(words(w).top - f.bottom),
          font: [getComputedStyle(n).fontSize, getComputedStyle(n).fontWeight].join(' '), inside: m.left <= f.left,
          round: getComputedStyle(q(key, face)).borderRadius, color: getComputedStyle(q(key, face)).color,
        };
      };
      const agent = (key) => ({ ...row(key, ' > .who > .kind', ' > .who > b', ' > .reply-body p'), kind: q(key, ' > .who > .kind')?.getAttribute('aria-label'), who: q(key, ' > .who > b')?.textContent, dot: ((el) => { const dot = el && getComputedStyle(el, '::before'); return dot && [dot.content, dot.width, dot.height].join(' '); })(q(key, ' > .who > .kind')), mark: Math.round(box(q(key, ' > .who > .kind > svg'))?.width ?? 0) });
      const mine = [...document.querySelectorAll('.thread .msg.me')].map((m) => m.dataset.msg);
      const person = ['pause', 'stop'].find((k) => !mine.includes(k));
      return {
        person: row(person, ' > .who > .member-avatar', ' > .who > .person-pill b', ' .bubble p'),
        agents: Object.fromEntries(['pause#0', 'pause#1', 'pause#2', 'stop#0', 'note#0', 'gem#0', 'anti#0', 'grok#0', 'newt#0'].map((k) => [k, agent(k)])),
        fold: Math.round(box(document.querySelector('.thread .chat-fold-line > .kind')).width),
        overflow: document.querySelector('.thread').scrollWidth - document.querySelector('.thread').clientWidth,
      };
    }, [ID, ['pause', 'stop', 'note', 'gem', 'anti', 'grok', 'newt'], KINDS]);
    const got = await draw();
    if (out) {
      for (const [part, key] of [['top', 'pause'], ['end', 'newt#0']]) {
        await page.locator(`.thread [data-msg="${key}"]`).evaluate((el, block) => el.scrollIntoView({ block }), part === 'top' ? 'start' : 'end');
        await page.waitForTimeout(150);
        await page.locator('.thread-box').screenshot({ path: `${out}/speakers-${name}-${part}${tag}.png` });
      }
    }
    if (process.env.SHOT_TAG === 'before') return;
    console.log(`${name}: ${JSON.stringify({ person: got.person, agent: got.agents['pause#2'] })}`);
    for (const [key, a] of Object.entries(got.agents)) {
      const at = `${name}, ${key}`;
      assert.deepEqual([a.face, a.name, a.font, a.words, a.level], [got.person.face, got.person.name, got.person.font, got.person.words, got.person.level], `${at}: the mark, name and words line up as a person's do`);
      assert.ok(Math.abs(a.below - got.person.below) <= 2, `${at}: the words start as far under the mark (${a.below}px) as a person's (${got.person.below}px)`);
      assert.equal(a.mark, a.kind === 'Agent' ? 0 : 22, `${at}: the backend's full mark`);
      if (a.kind === 'Agent') assert.equal(a.dot, '"" 12px 12px', `${at}: a plain dot for a backend with no mark`);
      assert.equal(a.color, 'rgb(42, 143, 82)', `${at}: in the agents' green`);
      assert.notEqual(a.round, got.person.round, `${at}: square where a person is round`);
      assert.ok(a.inside, `${at}: the mark stays inside its message`);
    }
    const kinds = Object.fromEntries(['pause#0', 'pause#1', 'pause#2', 'stop#0', 'gem#0', 'anti#0', 'grok#0', 'newt#0'].map((k) => [got.agents[k].who, got.agents[k].kind]));
    assert.deepEqual(kinds, Object.fromEntries(Object.entries(KINDS).map(([n, [, label]]) => [n, label])), `${name}: each agent's own name and backend`);
    assert.equal(got.fold, 18, `${name}: a folded run keeps its small marks`);
    assert.equal(got.overflow, 0, `${name}: no sideways scroll`);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

for (const [engine, view, w, h] of [[chromium, 'host', 1280, 1000], [webkit, 'host', 1280, 1000], [chromium, 'guest', 1280, 1000], [webkit, 'guest', 390, 1000]]) await run(engine, view, w, h);
console.log('chat speakers check passed');
