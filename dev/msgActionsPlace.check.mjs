// Headless check of where a message's actions are and when they show: one group at the message's top
// right, hidden until the message is pointed at or one of them has keyboard focus, and never moving
// the text. Covers the viewer's own messages, other people's and agents', in the channel and in an
// open thread. On a touch screen, which can't point, they always show. All fixture data.
// SHOT_TAG=before only takes the pictures.
//   python3 scripts/check-ui.py --timeout 110 -- node dev/msgActionsPlace.check.mjs [OUT_DIR]
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const ID = '01SEEDLOCAL';
const out = process.argv[2] ?? null;
const before = process.env.SHOT_TAG === 'before';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const KEEP = ['pause', 'stop', 'note1'];

function events(now) {
  const min = (m) => now - m * 60_000;
  const sent = (id, m, text, author) => ({ type: 'sent', id, at: min(m), to: ID, label: 'AD', text, ...(author ? { author } : {}) });
  return [
    sent('pause', 41, 'Can we give people a little longer to pause during dictation?', { id: 'm1', name: 'Maximiliana Oluwaseun Featherstonehaugh', role: 'guest' }),
    sent('stop', 27, 'Does Stop still end the recording immediately?'),
    { type: 'reply', id: 'stop', at: min(24), file: 'stop.md', seq: null, is_final: true, text: 'Yes. The button and shortcut both stop recording immediately.', from: 'Cedar' },
    { type: 'reply', id: 'pause', at: min(22), file: 'pause.md', seq: null, is_final: true, text: 'Yes. Two seconds longer is ready to try.', from: 'Cedar' },
    { type: 'posted', id: 'note1', at: min(20), file: 'note1.md', text: 'The countdown change is in review.' },
  ];
}

/** Each action's opacity, the group's place against its message, and where the message's text is. */
const read = (msg) => msg.evaluate((m) => {
  const tools = m.querySelector(':scope > .who > .who-tools');
  // Focusing may scroll the list; places are in its content, so that isn't the text moving.
  const list = m.closest('.thread, .thread-list');
  const at = (el) => { const r = el.getBoundingClientRect(); return [r.left, r.top + list.scrollTop, r.width, r.height].map((x) => Math.round(x * 10) / 10); };
  // The name's row, not the message's box: one that starts a conversation has a rule and space above it.
  const g = tools.getBoundingClientRect(), box = m.getBoundingClientRect(), who = tools.parentElement.getBoundingClientRect();
  const controls = [...tools.querySelectorAll(':scope > button, :scope > details > summary')];
  return {
    opacity: controls.map((c) => Number(getComputedStyle(c).opacity)),
    others: controls.filter((c) => !c.classList.contains('copy')).map((c) => Number(getComputedStyle(c).opacity)),
    size: Math.min(...controls.flatMap((c) => { const r = c.getBoundingClientRect(); return [r.width, r.height]; })),
    right: Math.round(box.right - g.right), top: Math.round(g.top - who.top),
    // Whether the group lies over the name or the time, as far as either is drawn.
    covers: [...m.querySelectorAll(':scope > .who > :is(b, .person-pill, .who-at)')].filter((el) => { const t = document.createRange(); t.selectNodeContents(el); const a = t.getBoundingClientRect(), b = el.getBoundingClientRect(); return g.left < Math.min(a.right, b.right) && g.top < Math.min(a.bottom, b.bottom) - 4 && g.bottom > a.top + 4; }).map((el) => el.className || 'name'),
    name: Math.round(m.querySelector(':scope > .who > :is(b, .person-pill)').getBoundingClientRect().width),
    text: [...m.querySelectorAll(':scope > .who > :is(b, .person-pill, .who-at), :scope > :is(.bubble, .reply-body) p, :scope > .bubble')].map(at), height: at(m)[3],
  };
});
const all = (r, o) => r.opacity.length >= 3 && r.opacity.every((x) => x === o);

async function run(engine, width, theme, touch) {
  const name = `${engine.name()}-${width}-${theme}${touch ? '-touch' : ''}`;
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width, height: 900 }, deviceScaleFactor: 2, colorScheme: theme, ...(touch ? { hasTouch: true, isMobile: true } : {}) });
    page.setDefaultTimeout(20_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(([key, list]) => localStorage.setItem(key, JSON.stringify(list)), [`yoke-mock-thread-${ID}`, events(Date.now())]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&agentnames&signedin=1&ownphoto&photos&update=none&members=3${touch ? '&mode=guest&access=owner' : ''}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.thread [data-msg="note1#0"]').waitFor({ state: 'attached' });
    await page.evaluate(async ([id, keep]) => {
      const { chat } = await import('/src/chat.ts');
      chat.threads.set(id, chat.threads.get(id).filter((e) => keep.includes(e.id)));
      (await import('/src/app.ts')).render();
    }, [ID, KEEP]);
    await page.waitForTimeout(700);
    const away = () => (touch ? null : page.mouse.move(2, 2));
    /** Opens each of the group's menus in turn: all of each stays inside the list. */
    const opens = async (msg, scope, at) => {
      for (const [menu, list] of [['.msg-menu', '.items'], ['.reaction-add', '.reaction-picker']]) {
        const button = msg.locator(`.who-tools > ${menu} > summary`);
        if (!await button.count()) continue;
        if (touch) await button.tap(); else { await msg.hover(); await button.click(); }
        await msg.locator(`${menu} ${list}`).waitFor();
        const spill = await msg.evaluate((m, [scope, list]) => { const t = m.closest(scope).getBoundingClientRect(), r = m.querySelector(`.who-tools ${list}`).getBoundingClientRect(); return [Math.round(r.left - t.left), Math.round(t.right - r.right)]; }, [scope, list]);
        assert.ok(spill.every((x) => x >= 0), `${at}: ${list} stays in the list (${spill})`);
        if (touch) await button.tap(); else await page.keyboard.press('Escape');
      }
    };
    const check = async (scope, key) => {
      const at = `${name} ${scope} ${key}`;
      const msg = page.locator(`${scope} .msg.spoken[data-msg="${key}"]`);
      await msg.scrollIntoViewIfNeeded();
      await away();
      await page.waitForTimeout(250);
      const rest = await read(msg);
      assert.ok(rest.right >= 0 && rest.right <= 2, `${at}: the group ends at the message's right edge (${rest.right}px short)`);
      assert.ok(rest.top >= -26 && rest.top <= (touch ? 16 : 2), `${at}: it is on the row of the name and time (${rest.top}px below its top)`);
      assert.deepEqual(rest.covers, [], `${at}: it leaves the name and the time clear`);
      if (touch) {
        assert.ok(all(rest, 1), `${at}: a touch screen shows every action (${rest.opacity})`);
        assert.ok(rest.size >= 24, `${at}: each is big enough to tap (${rest.size}px)`);
        if (key === 'pause') assert.ok(rest.name >= 240, `${at}: a long name keeps its row (${rest.name}px)`);
        await opens(msg, scope, at);
        return;
      }
      assert.ok(all(rest, 0), `${at}: hidden at rest (${rest.opacity})`);
      const words = await msg.locator(':scope > :is(.bubble, .reply-body) p').first().boundingBox();
      await page.mouse.move(words.x + 4, words.y + 4);
      await page.waitForTimeout(250);
      const hover = await read(msg);
      assert.ok(all(hover, 1), `${at}: all show when the message is pointed at (${hover.opacity})`);
      assert.deepEqual([hover.text, hover.height], [rest.text, rest.height], `${at}: pointing moves no text`);
      // A click leaves focus on the button; the group still goes once the pointer does.
      await msg.locator('.who-tools > .copy').click();
      await away();
      await page.waitForTimeout(250);
      // Copy itself says for a moment how it went.
      assert.ok((await read(msg)).others.every((x) => x === 0), `${at}: a click doesn't pin the group`);
      await page.evaluate(() => document.activeElement?.blur());
      await msg.locator('.who-tools > .message-reply').focus();
      await page.keyboard.press(engine === webkit ? 'Alt+Tab' : 'Tab');
      await page.waitForTimeout(250);
      const focus = await read(msg);
      assert.ok(await msg.evaluate((m) => !!m.querySelector('.who-tools :focus-visible')), `${at}: Tab reaches the actions`);
      assert.ok(all(focus, 1), `${at}: all show while one has keyboard focus (${focus.opacity})`);
      assert.deepEqual([focus.text, focus.height], [rest.text, rest.height], `${at}: focus moves no text`);
      await page.evaluate(() => document.activeElement?.blur());
      // Its menu holds the group open with the pointer elsewhere, and stays inside the list.
      await msg.hover();
      await msg.locator('.msg-menu > summary').click();
      await away();
      await page.waitForTimeout(250);
      assert.ok(all(await read(msg), 1), `${at}: all show while the menu is open`);
      await page.keyboard.press('Escape');
      await opens(msg, scope, at);
      await page.evaluate(() => document.activeElement?.blur());
    };
    const shot = async (what, where) => { if (out) await page.locator(where).screenshot({ path: `${out}/${name}-${what}${tag}.png` }); };
    if (!before) for (const key of ['pause', 'stop', 'note1#0']) await check('.thread', key);
    for (const [what, key] of [['theirs', 'pause'], ['own', 'stop'], ['agent', 'note1#0']]) {
      if (!touch) await page.locator(`.thread .msg.spoken[data-msg="${key}"] > .who`).hover();
      await page.waitForTimeout(250);
      await shot(what, '.thread-box');
    }
    // On the touch screen, the thread that starts with the long name.
    const first = touch ? 'pause' : 'stop';
    await page.locator(`.thread .thread-bar[data-thread="${first}"]`).click();
    await page.locator(`.thread-list [data-msg^="${first}#"]`).waitFor();
    await page.waitForTimeout(300);
    const answer = await page.locator(`.thread-list [data-msg^="${first}#"]`).getAttribute('data-msg');
    if (!before) for (const key of [first, answer]) await check('.thread-list', key);
    if (touch && !before) {
      // Why it can't be read aloud is a sentence among the actions: the row grows, off the text.
      const over = await page.locator(`.thread-list [data-msg="${answer}"]`).evaluate((m) => {
        const tools = m.querySelector(':scope > .who > .who-tools');
        const notice = Object.assign(document.createElement('span'), { className: 'listen-notice', textContent: 'This message is too long to read aloud here. Open Yoke on a Mac to hear all of it.' });
        tools.append(notice);
        const by = tools.getBoundingClientRect().bottom - m.querySelector(':scope > :is(.bubble, .reply-body) p').getBoundingClientRect().top;
        notice.remove();
        return Math.round(by);
      });
      assert.ok(over <= 0, `${name} thread: the read-aloud sentence stays off the text (${over}px over it)`);
    }
    if (!touch) await page.locator(`.thread-list [data-msg="${answer}"] > .who`).hover();
    await page.waitForTimeout(250);
    await shot('thread', '.thread-panel');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

await Promise.all([[chromium, 1280, 'light'], [webkit, 1280, 'dark'], [chromium, 560, 'light'], [webkit, 560, 'light'], [chromium, 390, 'light', true]].map((c) => run(...c)));
console.log(before ? 'pictures taken' : 'message actions sit at the top right and show when pointed at: check passed');
