// Headless check that the chat's messages and its message box share one column, centred between the
// channel list's border and the prompt rail's line: wide and narrow windows, with the Agents
// panel and without, the host's and an invited person's view, with long words, a wide code block and an
// attachment, none of which may stick out. All fixture data.
//   python3 scripts/check-ui.py --timeout 300 --base origin/main -- node dev/chatInsets.check.mjs [OUT_DIR]
// SHOT_TAG=before skips the asserts and only prints the measurements and takes the pictures.
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const ID = '01SEEDLOCAL';
const out = process.argv[2] ?? null;
const tag = process.env.SHOT_TAG ?? 'now';
const SETUPS = [
  ['host', 1280], ['host', 1000], ['host', 1100], ['host', 1700],
  ['guest', 1280], ['guest', 560],
  // Until the host's channels arrive, an invited person has no list.
  ['guest', 1280, false], ['guest', 560, false],
];

function events(now) {
  const priya = { id: 'm1', name: 'Priya Nair', role: 'guest' };
  const sent = (id, m, text, author) => ({ type: 'sent', id, at: now - m * 60_000, to: ID, label: 'AD', text, ...(author ? { author } : {}) });
  const done = (id, m, text) => ({ type: 'reply', id, at: now - m * 60_000, file: `${id}.md`, seq: null, is_final: true, text });
  return [
    sent('pause', 30, 'Can we give people a little longer to pause during dictation? Two seconds felt right on my laptop, and one second cut me off in the middle of a sentence.', priya),
    done('pause', 28, 'Yes. The pause is two seconds in the next build.'),
    sent('long', 20, `The recording is at https://example.com/${'recordings-from-the-tuesday-session/'.repeat(5)}`),
    done('long', 18, `Got it. I ran:\n\n\`\`\`\nnpm run check -- ${'--only dictation-pause '.repeat(8)}\n\`\`\`\n\nEverything passed.`),
  ];
}

async function run(engine, view, width, channels, panel) {
  const name = `${engine.name()}-${view}-${width}-${panel ? 'panel' : 'nopanel'}${channels ? '' : '-nochannels'}`;
  const page = await browsers.get(engine).newPage({ viewport: { width, height: 760 }, deviceScaleFactor: out ? 2 : 1 });
  try {
    page.setDefaultTimeout(30_000);
    await page.addInitScript(([key, list]) => localStorage.setItem(key, JSON.stringify(list)), [`yoke-mock-thread-${ID}`, events(Date.now())]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none&members=3&attach${view === 'guest' ? '&mode=guest' : ''}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.thread [data-msg="long"]').first().waitFor({ state: 'attached' });
    // The flag attaches a file and a picture to the host's next message a moment after the page loads.
    if (view === 'host') await page.locator('.composer-wrap .attach-strip > :nth-child(2)').waitFor();
    // Only this check's messages: the flags' own samples go.
    await page.evaluate(async (id) => {
      const { chat } = await import('/src/chat.ts');
      const { render } = await import('/src/app.ts');
      chat.threads.set(id, chat.threads.get(id).filter((e) => ['pause', 'long'].includes(e.id)));
      render();
    }, ID);
    await page.waitForTimeout(500);
    // Chat always has the panel beside it, but for an invited person's narrow window, where it starts
    // closed. Taking it out stands for a chat with none; so with the channels list. A redraw brings
    // both back, so they go in the same step as the measuring.
    const got = await page.evaluate(({ panel, channels }) => {
      if (!panel) { document.querySelector('aside.panel')?.remove(); document.querySelector('.window').classList.add('no-panel'); }
      if (!channels) document.querySelector('.channels')?.remove();
      const box = (el) => { const r = el.getBoundingClientRect(); return [r.left, r.right].map((x) => Math.round(x * 10) / 10); };
      const main = document.querySelector('main.chat');
      const list = main.querySelector('.channels');
      const beside = list && getComputedStyle(list).borderRightWidth !== '0px';
      const col = main.querySelector('.thread .col'); const composer = main.querySelector('.composer-wrap .col');
      const [l, r] = box(col);
      // How far what a thread bar shows starts from its message's words, past the message's picture.
      const bars = [...col.querySelectorAll('.msg.spoken + .thread-bar')].map((bar) => {
        const words = document.createRange(); words.selectNodeContents(bar.previousElementSibling.querySelector(':scope > :is(.bubble, .reply-body) p'));
        return Math.round(bar.firstElementChild.getBoundingClientRect().left - words.getBoundingClientRect().left);
      });
      const out = [...col.querySelectorAll('*'), ...composer.querySelectorAll('*')].filter((e) => {
        if (e.closest('pre, .msg-menu') || !e.checkVisibility()) return false; // A message's menu button hangs in the margin.
        const b = e.getBoundingClientRect(); return b.width > 1 && (b.left < l - 1 || b.right > r + 1);
      }).map((e) => `${e.tagName}.${e.className} ${box(e)}`).slice(0, 5);
      const row = composer.querySelector('.vc-row').getBoundingClientRect(); const send = composer.querySelector('.vc-send').getBoundingClientRect();
      return { send: Math.round(row.right - send.right), edges: [beside ? box(list)[1] : box(main)[0], box(main.querySelector('.rail-line'))[0]], messages: [l, r], composer: box(composer), bars, panel: !!document.querySelector('aside.panel'), channels: !!list,
        narrow: main.classList.contains('narrow'), attached: composer.querySelectorAll('.attach-strip > *').length, out, sideways: main.querySelector('.thread').scrollWidth - main.querySelector('.thread').clientWidth };
    }, { panel, channels });
    console.log(`${name}: ${JSON.stringify(got)}`);
    if (out) await page.screenshot({ path: `${out}/${name}-${tag}.png` });
    if (tag === 'before') return;
    assert.deepEqual([got.panel, got.channels], [panel, channels], `${name}: the panel and the channels list are as asked`);
    const near = (a, b, what) => assert.ok(Math.abs(a - b) <= 1, `${name}: ${what}: ${a} and ${b}`);
    near(got.messages[0], got.composer[0], 'left edges of the messages and the message box');
    near(got.messages[1], got.composer[1], 'right edges of the messages and the message box');
    near(got.messages[0] - got.edges[0], got.edges[1] - got.messages[1], 'space left and right of the column');
    assert.equal(got.bars.length, 2, `${name}: a thread bar shows under each message`);
    for (const bar of got.bars) near(bar, 0, 'px from a message\'s words to its thread bar\'s contents, and the px expected');
    assert.ok(got.send <= 12, `${name}: Send is ${got.send}px from the right edge of its row`);
    if (view === 'host') assert.equal(got.attached, 2, `${name}: a file and a picture are attached`);
    assert.deepEqual([got.out, got.sideways], [[], 0], `${name}: nothing sticks out of the column`);
  } finally {
    await page.close();
  }
}

const browsers = new Map();
for (const engine of [chromium, webkit]) browsers.set(engine, await engine.launch({ headless: true }));
try {
  for (const [view, width, channels = true] of SETUPS) await Promise.all([...browsers.keys()].flatMap((engine) => [true, false].map((panel) => run(engine, view, width, channels, panel))));
} finally {
  for (const b of browsers.values()) await b.close();
}
console.log('chat insets check passed');
