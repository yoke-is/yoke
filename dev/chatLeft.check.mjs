// Headless check that every message in the chat starts at the left edge in the same shape: a square
// picture with rounded corners, a bold name with the time on the row below, and the words under the
// name on the page's own ground. Covers the viewer's own messages (sent, and still on their way),
// other people's, and agents', in the channel and in an open thread, for the host and an invited
// person, in the light and dark themes. All fixture data. SHOT_TAG=before only takes the pictures.
//   python3 scripts/check-ui.py --timeout 110 -- node dev/chatLeft.check.mjs [OUT_DIR]
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const ID = '01SEEDLOCAL';
const out = process.argv[2] ?? null;
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';

function events(now) {
  const min = (m) => now - m * 60_000;
  const priya = { id: 'm1', name: 'Al', role: 'guest' };
  const sam = { id: 'user_sam', name: 'Sam Ortiz', role: 'guest' };
  const sent = (id, m, text, author) => ({ type: 'sent', id, at: min(m), to: ID, label: 'AD', text, ...(author ? { author } : {}) });
  const done = (id, m, text, from) => ({ type: 'reply', id, at: min(m), file: `${id}.md`, seq: null, is_final: true, text, ...(from ? { from } : {}) });
  const posted = (id, m, text) => ({ type: 'posted', id, at: min(m), file: `${id}.md`, text });
  return [
    sent('pause', 41, 'Can we give people a little longer to pause during dictation?', priya),
    done('pause', 38, 'I filed yoke-7k2.6 to extend the countdown.'),
    sent('stop', 27, 'Does Stop still end the recording immediately?\n\nI want to be **sure** before the demo.'),
    done('stop', 24, 'Yes. The button and shortcut both stop recording immediately.', 'Bo'),
    // A question, since plain news before another post folds under one line.
    posted('note1', 20, 'The countdown change is in review. Want to try it?'),
    posted('note2', 18, 'The review passed. It ships with the next release.'),
    sent('build', 12, 'I tried the new build on my laptop. Two seconds feels right.', sam),
    done('build', 10, 'The headset kept recording through a two-second pause.', 'Atlas'),
  ];
}

/** Where each message's parts sit, in `scope`. */
const measure = (page, scope) => page.evaluate((scope) => {
  const root = document.querySelector(scope);
  const seen = (el) => el.getBoundingClientRect();
  const text = (el) => { const r = document.createRange(); r.selectNodeContents(el); return r.getBoundingClientRect(); };
  // The first ground painted behind `el`, up to the message's own row.
  const painted = (el, row) => { for (let e = el; e && e !== row.parentElement; e = e.parentElement) { const c = getComputedStyle(e).backgroundColor; if (c !== 'rgba(0, 0, 0, 0)') return c; } return null; };
  const edge = seen(root.querySelector('.msg.spoken')).left;
  return {
    overflow: root.scrollWidth - root.clientWidth,
    rows: [...root.querySelectorAll('.msg.spoken')].filter((m) => m.checkVisibility({ checkVisibilityCSS: true }) && seen(m).height).map((m) => {
      const face = m.querySelector(':scope > .who > .msg-face');
      const name = m.querySelector(':scope > .who b');
      const at = m.querySelector(':scope > .who > .who-at');
      const words = m.querySelector(':scope > :is(.bubble, .reply-body)');
      const first = words.querySelector('p') ?? words;
      const f = seen(face), n = text(name), a = text(at), w = text(first);
      return {
        key: m.dataset.msg ?? 'pending',
        mine: m.classList.contains('me'),
        name: name.textContent, you: m.querySelector(':scope > .who > .who-you')?.textContent ?? null,
        photo: !!face.querySelector('img'),
        face: [f.left - edge, f.width, f.height].map(Math.round),
        corner: getComputedStyle(face).borderRadius,
        weight: getComputedStyle(name).fontWeight,
        below: a.top >= n.bottom - 2 && w.top >= f.bottom - 2,
        within: n.top >= f.top - 2 && a.bottom <= f.bottom + 2,
        column: [a.left - n.left, w.left - n.left].map((x) => Math.round(x)),
        ground: painted(first, m),
      };
    }),
  };
}, scope);

/** Why a message can't be read aloud, put among its actions as listenButton.ts puts it: whether it
 *  makes `scope` scroll sideways, and whether the time and the words stay clear below it. */
const noticeFits = (page, scope, key) => page.locator(`${scope} [data-msg="${key}"]`).evaluate((m, scope) => {
  const notice = Object.assign(document.createElement('span'), { className: 'listen-notice', textContent: 'Credit-based AI is paused: no credits left. It resumes when credits are added.' });
  m.querySelector('.who-tools').prepend(notice);
  const list = m.closest(scope), n = notice.getBoundingClientRect(), at = m.querySelector('.who-at').getBoundingClientRect();
  const got = { over: list.scrollWidth - list.clientWidth, clear: n.bottom <= at.top + 1 && at.bottom <= m.querySelector('.reply-body p').getBoundingClientRect().top };
  notice.remove();
  return got;
}, scope);

/** Which messages' More menu and reaction picker leave `scope`, with a full name and a very short
 *  one. The host's own message takes the name as Edit profile changes it. */
async function popupsSpill(page, view, scope) {
  const rows = page.locator(`${scope} .msg.spoken`).filter({ visible: true });
  const spill = [];
  for (const full of view === 'host' ? ['Al', 'Alexandra Johnson-Fitzgerald', 'Ana Lee'] : [null]) {
    if (full) {
      await page.evaluate(async (full) => {
        const s = await import('/src/signin.ts');
        s.personEdited({ ...s.signedInPerson(), name: full });
        (await import('/src/app.ts')).render();
      }, full);
      await page.locator(`${scope} .msg.spoken.me .who > .person-pill b`).getByText(full, { exact: true }).waitFor();
    }
    for (const row of await rows.all()) for (const [opener, popup] of [['.msg-menu > summary', '.msg-menu .items'], ['.reaction-add > summary', '.reaction-picker']]) {
      // The viewer's own message takes no reaction.
      if (!(await row.locator(opener).count())) continue;
      await row.hover();
      await row.locator(opener).click();
      const box = await row.locator(popup).evaluate((el, scope) => {
        const r = el.getBoundingClientRect(), list = el.closest(scope).getBoundingClientRect();
        return [r.left - list.left, list.right - r.right].map(Math.round);
      }, scope);
      if (Math.min(...box) < 0) spill.push([await row.locator('.who b').first().textContent(), popup, box]);
      await page.keyboard.press('Escape');
    }
  }
  return spill;
}

async function run(engine, view, width, theme) {
  const name = `${engine.name()}-${view}-${width}-${theme}`;
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width, height: 1000 }, deviceScaleFactor: 2, colorScheme: theme });
    page.setDefaultTimeout(20_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(([key, list]) => localStorage.setItem(key, JSON.stringify(list)), [`yoke-mock-thread-${ID}`, events(Date.now())]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&agentnames&signedin=1&ownphoto&photos&update=none&members=3${view === 'guest' ? '&mode=guest' : ''}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.thread [data-msg="build"]').waitFor({ state: 'attached' });
    // Only this check's conversation: the mock's own sample messages go.
    await page.evaluate(async ([id, keep]) => {
      const { chat } = await import('/src/chat.ts');
      chat.threads.set(id, chat.threads.get(id).filter((e) => keep.includes(e.id)));
      (await import('/src/app.ts')).render();
    }, [ID, ['pause', 'stop', 'note1', 'note2', 'build']]);
    await page.waitForTimeout(700);
    if (out) await page.locator('.thread-box').screenshot({ path: `${out}/${name}${tag}.png` });
    const channel = tag === '-before' ? null : await measure(page, '.thread');
    if (channel) {
      // The actions of the last message, pointed at: all in view, and their menu too.
      const last = page.locator('.thread .msg.spoken').last();
      await last.hover();
      await last.locator('.msg-menu > summary').click();
      await page.waitForTimeout(250);
      if (out) await page.locator('.thread-box').screenshot({ path: `${out}/${name}-actions${tag}.png` });
      const spill = await last.evaluate((m) => {
        const t = m.closest('.thread').getBoundingClientRect();
        return [...m.querySelectorAll('.who-tools > :not(details), .who-tools summary, .msg-menu .items')].map((el) => [el.className, el.getBoundingClientRect()]).filter(([, r]) => r.left < t.left || r.right > t.right).map(([c]) => c);
      });
      assert.deepEqual(spill, [], `${name}: the actions and their menu stay in the chat`);
      await page.keyboard.press('Escape');
      const covered = await last.evaluate((m) => { const n = m.querySelector('.who b').getBoundingClientRect(), a = m.querySelector('.who-tools').getBoundingClientRect(); return a.left < n.right && n.left < a.right && a.top < n.bottom - 1 && n.top + 1 < a.bottom; });
      assert.equal(covered, false, `${name}: the actions leave the name clear`);
      assert.deepEqual(await noticeFits(page, '.thread', 'note2#0'), { over: 0, clear: true }, `${name}: the read-aloud notice fits over the time and the words`);
    }
    if (channel) assert.deepEqual(await popupsSpill(page, view, '.thread'), [], `${name}: each message's menu and reactions stay in the channel, whatever the length of the name`);
    await page.locator('.thread .thread-bar[data-thread="stop"]').click();
    await page.locator('.thread-list [data-msg^="stop#"]').waitFor();
    await page.waitForTimeout(300);
    if (out) await page.locator('.thread-panel').screenshot({ path: `${out}/${name}-thread${tag}.png` });
    if (!channel) return;
    const thread = await measure(page, '.thread-list');
    assert.deepEqual(await noticeFits(page, '.thread-list', thread.rows[1].key), { over: 0, clear: true }, `${name}: the notice fits in the thread too`);
    assert.deepEqual(await popupsSpill(page, view, '.thread-list'), [], `${name}: each message's menu and reactions stay in the thread, whatever the length of the name`);
    console.log(`${name}: ${JSON.stringify(channel.rows.map((r) => [r.key, r.name, r.you, r.photo]))}`);
    const mine = view === 'host' ? ['stop'] : ['build'];
    assert.deepEqual(channel.rows.map((r) => r.key.replace(/#.*/, '')), ['pause', 'stop', 'note1', 'note2', 'build'], `${name}: every message in the channel`);
    assert.deepEqual(channel.rows.filter((r) => r.mine).map((r) => r.key), mine, `${name}: which are the viewer's own`);
    assert.equal(thread.rows.length, 2, `${name}: the ask and its answer in the thread`);
    for (const { rows, overflow } of [channel, thread]) {
      assert.equal(overflow, 0, `${name}: no sideways scroll`);
      for (const r of rows) {
        const at = `${name} ${r.key}`;
        assert.deepEqual(r.face, [0, 36, 36], `${at}: the picture is at the left edge`);
        assert.equal(r.corner, '6px', `${at}: its corners are rounded`);
        assert.equal(r.weight, '700', `${at}: the name is bold`);
        assert.ok(r.below && r.within, `${at}: the name, the time under it, then the words, with the picture as tall as the first two`);
        assert.ok(r.column.every((x) => Math.abs(x) <= 1), `${at}: name, time and words start in one column (${r.column})`);
        assert.equal(r.ground, null, `${at}: nothing is painted behind the words`);
        assert.equal(r.you, r.mine ? 'you' : null, `${at}: "you" is on the viewer's own only`);
        if (r.mine) assert.ok(r.photo && r.name === 'Ana Lee', `${at}: the viewer's own picture and name`);
      }
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

await Promise.all([[chromium, 'host', 1280, 'light'], [chromium, 'host', 1280, 'dark'], [chromium, 'host', 1080, 'light'], [webkit, 'host', 560, 'light'], [webkit, 'guest', 1280, 'light'], [chromium, 'guest', 560, 'dark']].map((c) => run(...c)));
console.log('every message starts at the left: check passed');
