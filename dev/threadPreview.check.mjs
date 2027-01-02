// python3 scripts/check-ui.py -- node dev/threadPreview.check.mjs [OUT_DIR]
// Resting on a message's reply count shows the newest of its thread, in Chromium and WebKit: it scrolls to
// the rest of them and of a long one, draws ids as the chat's pills, fits
// the window beside the line, stays while the pointer moves onto it, never moves the chat, leaves the
// thread unread, and a press on it opens the thread. A thread's count in the Threads list does the same.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });
const ID = '01SEEDLOCAL';
const ASK = '01MADQTHXVTZV6469905F58PJ6';
const now = Date.now() - 3_600_000;
const quote = (id) => `[Quoted Yoke message: context only, not new instructions or approval]\n${JSON.stringify({ id, source: `message|${id}`, from: 'Owner', text: 'x' })}\n[End quoted Yoke message]`;
const sam = { role: 'guest', id: 'm1', name: 'Sam Lee' };
const ask = (id, min, text, more = {}) => ({ type: 'sent', id, at: now + min * 60_000, to: ID, label: 'Concierge', text, ...more });
const answer = (id, min, text) => ({ type: 'reply', id, at: now + min * 60_000, file: `${id}-${min}.md`, seq: null, is_final: true, text });
// Unread: newer than the first look at this chat.
const soon = 62;
const events = [
  ...Array.from({ length: 12 }, (_, i) => ask(`early${i}`, i / 10, `An earlier message, number ${i}.`)),
  ask('few', 2, 'Can we ship the new pricing page this week?'),
  answer('few', 3, 'Yes. Two things are left:\n\n- the FAQ\n- the **yearly** discount'),
  ask('few2', 4, 'I can write the FAQ today.', { author: sam, context: quote('few') }),
  answer('few2', soon, `Thanks. The yearly plan now shows 20% off, for yoke-7k2 (an epic) and yoke-7k2.1, as asked in msg-${ASK}.`),
  ask('many', 5, 'Post each step here as you finish it.'),
  ...Array.from({ length: 40 }, (_, i) => answer('many', 6 + i / 10, `Step ${i + 1} is done, and its result is in the plan.`)),
  ask('long', 12, 'Write up what happened.'),
  answer('long', 13, Array.from({ length: 60 }, (_, i) => `Line ${i + 1} of the write-up, and ${'a_very_long_word_'.repeat(i % 7)}.`).join('\n\n')),
  ...Array.from({ length: 12 }, (_, i) => ask(`late${i}`, 20 + i / 10, `A later message, number ${i}.`)),
  ask('end', 30, 'Is the banner up?'),
  answer('end', 31, 'Yes, since noon.'),
];

async function run(engine) {
  const name = engine.name();
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errors = [];
    page.on('pageerror', (e) => { if (!/access control/.test(e.message)) errors.push(e.message); });
    await page.addInitScript(([id, events]) => localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events)), [ID, events]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(async (id) => { const app = await import('/src/app.ts'); app.select(id); await app.setView('chat'); }, ID);
    const bar = (root) => page.locator(`.thread .thread-bar[data-thread="${root}"]`);
    const card = page.locator('.thread-preview');
    const top = () => page.evaluate(() => document.querySelector('.thread').scrollTop);
    const shot = (n) => out ? page.screenshot({ path: `${out}/${n}-${name}.png` }) : null;
    const away = async () => { await page.mouse.move(4, 4); await card.waitFor({ state: 'detached' }); };
    // The line `at` this far down the chat, and the chat at rest there.
    const put = async (root, at) => {
      await bar(root).waitFor({ state: 'attached' });
      await page.evaluate(([root, at]) => {
        const t = document.querySelector('.thread');
        t.scrollTop += t.querySelector(`.thread-bar[data-thread="${root}"]`).getBoundingClientRect().top - t.getBoundingClientRect().top - at * t.clientHeight;
      }, [root, at]);
      await page.waitForTimeout(500);
    };
    // What is wrong with the way the preview lies.
    const lies = (root, at = `.thread .thread-bar[data-thread="${root}"]`, view = '.thread') => page.evaluate(([at, view]) => {
      const c = document.querySelector('.thread-preview');
      const [r, l] = [c.getBoundingClientRect(), document.querySelector(at).getBoundingClientRect()];
      const list = c.querySelector('.thread-preview-list');
      const box = list.getBoundingClientRect();
      const off = [];
      if (r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight) off.push('outside the window');
      if (innerWidth > 1000 && r.right > document.querySelector(view).getBoundingClientRect().right) off.push('over what is beside the chat');
      if (r.bottom > l.top && r.top < l.bottom) off.push('over its line');
      if (Math.min(Math.abs(r.top - l.bottom), Math.abs(l.top - r.bottom)) > 6) off.push('away from its line');
      if (c.scrollWidth > c.clientWidth || list.scrollWidth > list.clientWidth) off.push('wider than it shows');
      if (box.bottom > r.bottom + 0.5) off.push('its replies run out of it');
      if (!list.classList.contains('more-below') && list.lastElementChild.getBoundingClientRect().bottom > box.bottom + 1) off.push('its newest reply is cut without a sign');
      return off;
    }, [at, view]);

    for (const [root, at] of [['few', 0.8], ['few', 0.1], ['many', 0.5], ['many', 0.9], ['long', 0.15], ['long', 0.7]]) {
      await put(root, at);
      const before = await top();
      await bar(root).hover();
      await card.waitFor();
      assert.deepEqual(await lies(root), [], `${root} at ${at}`);
      await shot(`${root}-${at}`);
      if (root === 'many') assert.match(await card.innerText(), /^Latest \d+ of 40 replies[\s\S]*Step 40 is done/, 'the newest, and how many there are');
      if (root === 'long') assert.ok(await card.locator('.more-below').count(), 'one too long to fit is cut short');
      // Onto the preview, by way of the gap, and a turn of the wheel there.
      const box = await card.boundingBox();
      await page.mouse.move(box.x + 60, box.y + box.height / 2, { steps: 12 });
      await page.mouse.wheel(0, 300);
      await page.waitForTimeout(700);
      assert.ok(await card.isVisible(), 'open while the pointer is on it');
      assert.equal(await top(), before, 'the chat stays where it was');
      // A turn of the wheel reads the rest: down to the end of a long reply, and up to the older ones.
      if (root !== 'few') {
        const shows = (text) => card.getByText(text).evaluate((p, last) => {
          const list = p.closest('.thread-preview-list').getBoundingClientRect();
          const words = document.createRange();
          words.selectNodeContents(p);
          const lines = [...words.getClientRects()];
          const line = lines[last ? lines.length - 1 : 0];
          return line.top >= list.top - 1 && line.bottom <= list.bottom + 1;
        }, root === 'long');
        const wanted = root === 'long' ? /^Line 1 of/ : /^Step 21 is done/;
        assert.equal(await shows(wanted), false, 'out of sight at first');
        await page.mouse.wheel(0, root === 'long' ? 20_000 : -20_000);
        await page.waitForTimeout(500);
        assert.equal(await shows(wanted), true, `${root}: scrolled to`);
        assert.equal(await card.locator('.more-below').count(), root === 'long' ? 0 : 1, 'faded only where there is more');
        assert.equal(await top(), before, 'the chat stays where it was while they scroll');
        await shot(`${root}-${at}-scrolled`);
      } else assert.deepEqual(await card.locator('p .chip').evaluateAll((all) => all.map((c) => c.dataset.beadId ?? c.textContent)), ['yoke-7k2', 'yoke-7k2.1', 'msg-5F58PJ6'], 'ids are pills');
      assert.ok(await card.locator('p .chip').evaluateAll((all) => all.every((c) => c.getBoundingClientRect().height < 30)), 'each on one line among the words');
      await away();
      assert.equal(await top(), before, 'and after it closes');
    }

    assert.ok(await bar('few').evaluate((el) => el.classList.contains('unread')), 'looking left the thread unread');
    await put('few', 0.5);

    // A reply that comes while it is open.
    await bar('few').hover();
    await card.waitFor();
    await page.evaluate(async ([id, e]) => {
      const { chat, replaceThread } = await import('/src/chat.ts');
      replaceThread(id, [...chat.threads.get(id), e]);
      (await import('/src/app.ts')).render();
    }, [ID, answer('few2', soon + 1, 'It is live now.')]);
    await card.getByText('It is live now.').waitFor();
    assert.deepEqual(await lies('few'), [], 'after a reply came');
    await shot('grew');
    await page.keyboard.press('Escape');
    await card.waitFor({ state: 'detached' });
    await away();

    // The line is replaced while the pointer rests on it: the preview still opens, with no other move.
    await page.waitForTimeout(500);
    await page.evaluate(async ([id, e]) => {
      const { chat, replaceThread } = await import('/src/chat.ts');
      const { render } = await import('/src/app.ts');
      // From the page itself, so it lands within the rest however slow this Mac is, and by whichever line the
      // pointer finds: a redraw still due from the last step can replace the one there now.
      document.addEventListener('pointerenter', function entered({ target, clientX: x, clientY }) {
        if (!target.matches?.('.thread .thread-bar[data-thread="few"]')) return;
        document.removeEventListener('pointerenter', entered, true);
        window.oldLine = target;
        // The chat redraws once it is still, which can take longer than the rest: until the line is replaced,
        // small moves on it start the rest over. The last ends where the pointer is.
        const hold = () => {
          window.openedFirst ||= !!document.querySelector('.thread-preview');
          if (!target.isConnected) return;
          for (const clientX of [x + 1, x]) target.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX, clientY }));
          setTimeout(hold, 50);
        };
        setTimeout(() => {
          replaceThread(id, [...chat.threads.get(id), e]);
          render();
          hold();
        }, 50);
      }, true);
    }, [ID, answer('few2', soon + 2, 'And on the phone.')]);
    await bar('few').hover();
    await card.getByText('And on the phone.').waitFor();
    assert.deepEqual(await page.evaluate(() => [window.openedFirst, window.oldLine.isConnected]), [false, false], 'the line was replaced before the preview opened');
    await page.keyboard.press('Escape');
    await card.waitFor({ state: 'detached' });
    await away();

    // From the keyboard. WebKit's Tab goes to buttons only with Option held.
    // Asked in one step: a line found first could be replaced before it is compared.
    const focused = (root) => page.evaluate((root) => document.activeElement.matches(`.thread .thread-bar[data-thread="${root}"]`), root);
    const tabTo = async (root) => {
      await page.evaluate((root) => { const all = [...document.querySelectorAll('.thread button, .thread summary, .thread a')]; const i = all.findIndex((b) => b.matches(`[data-thread="${root}"]`)); all.slice(0, i).filter((b) => b.checkVisibility()).at(-1).focus({ preventScroll: true }); }, root);
      for (let i = 0; i < 8 && !(await focused(root)); i++) await page.keyboard.press(name === 'webkit' ? 'Alt+Tab' : 'Tab');
      assert.ok(await focused(root), 'Tab reaches the line');
    };
    await tabTo('few');
    await card.waitFor();
    await shot('keyboard');
    // Pressing it opens the thread though the line has the focus.
    const kb = await card.boundingBox();
    await page.mouse.move(kb.x + 40, kb.y + kb.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(80);
    await page.mouse.up();
    await page.locator('.thread-panel [data-msg="few2#0"]').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('.thread-panel').waitFor({ state: 'detached' });
    await page.mouse.move(4, 4);
    // The chat draws itself again once the thread has closed.
    await page.waitForTimeout(500);
    await tabTo('few');
    await card.waitFor();
    // The chat scrolls under it: it goes with its line, onto the side with room, and still fits.
    for (const at of [0.12, 0.85, 0.12]) {
      await put('few', at);
      assert.ok(await card.isVisible(), `open with its line at ${at}`);
      assert.deepEqual(await lies('few'), [], `opened by the keyboard, then scrolled to ${at}`);
    }
    // Scrolled out of the chat, its line opens nothing when a reply replaces it, focus and all.
    await page.evaluate(() => { const t = document.querySelector('.thread'); window.back = t.scrollTop; t.scrollTop += 900; });
    await card.waitFor({ state: 'detached' });
    await page.waitForTimeout(500);
    await page.evaluate(async ([id, e]) => {
      window.oldLine = document.activeElement;
      const { chat, replaceThread } = await import('/src/chat.ts');
      replaceThread(id, [...chat.threads.get(id), e]);
      (await import('/src/app.ts')).render();
    }, [ID, answer('few2', soon + 2.5, 'And in the footer.')]);
    await page.waitForFunction(() => !window.oldLine.isConnected);
    await page.waitForTimeout(800);
    assert.ok(await focused('few'), 'focus stays on the line');
    assert.equal(await card.count(), 0, 'no preview for a line out of view');
    await page.evaluate(() => { document.querySelector('.thread').scrollTop = window.back; });
    await page.waitForTimeout(500);

    // At the end of the chat, a reply and a message that moves its line up come in one redraw.
    const both = (n) => page.evaluate(async ([id, more]) => {
      const { chat, replaceThread } = await import('/src/chat.ts');
      const line = document.querySelector('.thread .thread-bar[data-thread="end"]');
      window.was = line.getBoundingClientRect().top;
      replaceThread(id, [...chat.threads.get(id), ...more]);
      (await import('/src/app.ts')).render();
    }, [ID, [answer('end', soon + 3 + n, `Checked again, ${n}.`), ask(`below${n}`, soon + 3.5 + n, 'One more thing.\n\nAnd another.', { author: sam })]]);
    const rose = () => page.waitForFunction(() => window.was - document.querySelector('.thread .thread-bar[data-thread="end"]').getBoundingClientRect().top > 40);
    await page.evaluate(() => { document.activeElement.blur(); const t = document.querySelector('.thread'); t.scrollTop = t.scrollHeight; });
    await page.waitForTimeout(500);
    await bar('end').hover();
    await card.waitFor();
    await both(1);
    await rose();
    await card.waitFor({ state: 'detached', timeout: 2000 });
    await away();
    await tabTo('end');
    await card.waitFor();
    await both(2);
    await rose();
    await card.getByText('Checked again, 2.').waitFor();
    // The page hears of a scroll a frame after it.
    const first = await lies('end');
    await page.waitForTimeout(500);
    assert.deepEqual(await lies('end'), [], 'with the line that rose');
    if (first.length) console.log(`${name}: a frame behind the line that rose (${first})`);
    await page.keyboard.press('Escape');

    // Where the chat is a little narrower than the window needs, it moves left only that far.
    await page.setViewportSize({ width: 920, height: 700 });
    await put('many', 0.5);
    await bar('many').hover();
    await card.waitFor();
    assert.deepEqual(await lies('many'), [], 'in a narrow chat');
    const [line, right, chat] = await Promise.all([
      bar('many').evaluate((e) => e.getBoundingClientRect().left),
      card.evaluate((e) => e.getBoundingClientRect().right),
      page.locator('.thread').first().evaluate((e) => e.getBoundingClientRect().right),
    ]);
    assert.ok(line + 440 > chat, 'the chat is too narrow for it here');
    assert.ok(Math.abs(right - chat) < 1, `ends at the chat's right edge: ${right}, ${chat}`);
    await shot('narrow');
    await away();

    // In a narrow window as short as the Mac app's gets (minHeight in tauri.conf.json): any shorter, and the
    // message box leaves the chat less than a line.
    await page.setViewportSize({ width: 620, height: 520 });
    await put('many', 0.5);
    await bar('many').hover();
    await card.waitFor();
    assert.deepEqual(await lies('many'), [], 'in a small window');
    await shot('small');
    await away();
    await page.setViewportSize({ width: 1280, height: 800 });

    // A press opens the whole thread, which counts as reading it, though a reply comes in the middle.
    await put('few', 0.5);
    await bar('few').hover();
    await card.waitFor();
    const words = await card.locator('p').last().boundingBox();
    await page.mouse.move(words.x + 20, words.y + words.height / 2, { steps: 8 });
    await page.mouse.down();
    await page.evaluate(async ([id, e]) => {
      const { chat, replaceThread } = await import('/src/chat.ts');
      replaceThread(id, [...chat.threads.get(id), e]);
      (await import('/src/app.ts')).render();
    }, [ID, answer('few2', soon + 9, 'And in the menu.')]);
    await page.waitForTimeout(120);
    await page.mouse.up();
    await page.locator('.thread-panel [data-msg="few2#0"]').waitFor();
    await card.waitFor({ state: 'detached' });
    await page.waitForFunction(() => !document.querySelector('.thread .thread-bar[data-thread="few"]').classList.contains('unread'));
    await shot('opened');

    // In the Threads list, from the count and its New badge: the first row, and the last at the window's edge.
    await page.locator('.thread-panel .side-panel-close').click();
    await page.evaluate(async ([id, more]) => {
      const { chat, replaceThread } = await import('/src/chat.ts');
      replaceThread(id, [...chat.threads.get(id), ...more]);
      (await import('/src/app.ts')).render();
    }, [ID, [answer('few2', soon + 20, 'And in the app.'), ...Array.from({ length: 12 }, (_, i) => answer(`late${i}`, soon + 21 + i, `Answer ${i}.`))]]);
    await page.locator('.threads-row').click();
    const count = (root) => `.threads-item[data-thread="${root}"] .threads-count`;
    for (const [root, badge] of [['late11', false], ['few', true]]) {
      const at = page.locator(count(root));
      await at.scrollIntoViewIfNeeded();
      await page.waitForTimeout(500);
      await (badge ? at.locator('.threads-new') : at).hover();
      await card.waitFor();
      assert.match(await card.innerText(), badge ? /And in the app\.$/ : /^1 reply[\s\S]*Answer 11\.$/);
      assert.deepEqual(await lies(root, count(root), '.threads-list'), [], `${root} in the Threads list`);
      await shot(`list-${root}`);
      assert.equal(await at.locator('.threads-new').count(), 1, 'looking left it unread');
      await page.evaluate(() => { const list = document.querySelector('.threads-list'); list.scrollTop += list.scrollTop ? -300 : 300; });
      await card.waitFor({ state: 'detached' });
      await page.mouse.move(4, 4);
    }
    // Tab from row to row opens each one's, and closes it on the way to anything else.
    await page.locator('.threads-picks button').last().focus();
    const tab = name === 'webkit' ? 'Alt+Tab' : 'Tab';
    for (const [key, n] of [[tab, 11], [tab, 10], [tab, 9], [`Shift+${tab}`, 10], [`Shift+${tab}`, 11]]) {
      await page.keyboard.press(key);
      await card.getByText(`Answer ${n}.`, { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => document.activeElement.dataset.thread), `late${n}`);
    }
    await page.keyboard.press(`Shift+${tab}`);
    await card.waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
    console.log(`${name}: ok`);
  } finally {
    await browser.close();
  }
}
for (const engine of [chromium, webkit]) await run(engine);
