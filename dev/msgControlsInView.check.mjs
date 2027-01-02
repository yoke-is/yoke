// python3 scripts/check-ui.py --timeout 180 -- node dev/msgControlsInView.check.mjs [OUT_DIR]
// Pointing at the middle of any message on screen shows its actions on screen, also when the
// message's top is scrolled out of view: after a switch of channel, after closing a thread, after
// scrolling up, as the chat scrolls under a still pointer, and in a thread. They can be pressed, over
// a code block too, or straight on the part the list's top leaves, and the message stays the same
// element as another arrives. Runs in Chromium and WebKit, wide and with the narrow chat.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const ID = '01SEEDLOCAL';
const out = process.argv[2];
const words = (n) => 'The relay keeps what it was sent for a day, then lets it go. '.repeat(n);
const now = Date.now();
const posted = (id, min, text) => ({ type: 'posted', id, at: now - min * 60_000, file: `${id}.md`, text });
const events = [
  // Questions, since plain news from an agent folds under one line.
  ...Array.from({ length: 40 }, (_, i) => posted(`q${i}`, 300 - i, `Post ${i}? ${words(1 + (i % 5) * 2)}`)),
  { type: 'sent', id: 'ask', at: now - 90 * 60_000, to: ID, label: 'Concierge', text: 'Can we ship it?' },
  { type: 'reply', id: 'ask', at: now - 89 * 60_000, file: 'ask.md', seq: null, is_final: true, text: `Yes.\n\n\`\`\`\n${Array.from({ length: 90 }, (_, i) => `line ${i} ${words(2)}`).join('\n')}\n\`\`\`` },
  // Taller than the chat, so at the end its top is always out of view.
  posted('tall', 60, Array.from({ length: 14 }, (_, i) => `Part ${i}. ${words(4)}`).join('\n\n')),
];
const failed = [];
let ranAtRest = 0;

/** In the page: each message with enough in view to point at, and the middle of that part. */
const onScreen = (list) => {
  const v = list.getBoundingClientRect();
  return [...list.querySelectorAll('.msg[data-msg]')].map((m) => {
    const r = m.getBoundingClientRect(), top = Math.max(r.top, v.top), bottom = Math.min(r.bottom, v.bottom);
    return { key: m.dataset.msg, x: r.x + r.width / 2, y: (top + bottom) / 2, seen: bottom - top, cut: r.top < v.top };
  }).filter((m) => m.seen >= 60);
};
/** In the page: whether a message's actions show, are inside the list's view, and take a press. */
const shows = (list, key) => {
  const tools = list.querySelector(`[data-msg="${key}"] > .who > .who-tools`);
  const v = list.getBoundingClientRect(), r = tools.getBoundingClientRect();
  const lit = [...tools.querySelectorAll(':scope > button, :scope > details > summary')].every((c) => getComputedStyle(c).opacity === '1');
  const c = tools.querySelector(':scope > .copy').getBoundingClientRect();
  const press = tools.querySelector(":scope > .copy").contains(document.elementFromPoint(c.x + c.width / 2, c.y + c.height / 2));
  return { lit, press, inView: r.top >= v.top && r.bottom <= v.bottom && r.left >= v.left && r.right <= v.right, top: Math.round(r.top - v.top) };
};

async function run(engine, width) {
  const browser = await engine.launch({ headless: true });
  const name = `${engine.name()} ${width}`;
  try {
    const page = await browser.newPage({ viewport: { width, height: 860 } });
    page.setDefaultTimeout(15_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(([key, events]) => localStorage.setItem(key, JSON.stringify(events)), [`yoke-mock-thread-${ID}`, events]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none&demochannels`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const chat = page.locator('main .thread');
    await chat.locator('[data-msg="tall#0"]').waitFor();
    assert.equal(await page.locator('main.chat.narrow').count(), width < 1000 ? 1 : 0, `${name}: the narrow chat`);

    /** Waits for a message's actions to show, however late this machine draws them; never is a failure. */
    const mustShow = async (list, key, when) => {
      let r;
      for (const end = Date.now() + 3000; ;) {
        r = await list.evaluate(shows, key).catch((e) => e.message);
        if (r.lit && r.press && r.inView) return;
        if (Date.now() > end) break;
        await page.waitForTimeout(50);
      }
      failed.push(`${name}, ${when}: ${JSON.stringify(r)}`);
    };
    /** `messages` of the list, each pointed at from outside the list. */
    const pointAt = async (list, when) => {
      await page.waitForTimeout(500);
      const messages = await list.evaluate(onScreen);
      assert.ok(messages.some((m) => m.cut), `${name}, ${when}: a message has its top out of view (${JSON.stringify(messages)})`);
      for (const m of messages) {
        await page.mouse.move(m.x, m.y);
        await mustShow(list, m.key, `${when}: ${m.key}${m.cut ? ', its top out of view' : ''}`);
      }
    };
    /** Wheel up `px`, and on until a message's top is out of view, wherever this machine's font puts it. */
    const wheelUp = async (px) => {
      const at = await chat.boundingBox();
      await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
      for (let up = 0; up < px + 600; up += 60) {
        if (up >= px) {
          await page.waitForTimeout(400);
          if ((await chat.evaluate(onScreen)).some((m) => m.cut)) return;
        }
        await page.mouse.wheel(0, -60);
        await page.waitForTimeout(16);
      }
    };
    const channel = (id) => page.locator(`[data-channel="${id}"]`).first().click();

    await channel('c-launch');
    await chat.locator('[data-msg="01MSGLAUNCH1"]').waitFor();
    await channel('general');
    await pointAt(chat, 'after a switch of channel');
    if (out) await page.screenshot({ path: `${out}/${engine.name()}-${width}${process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : ''}.png` });

    // Another message arrives: the one pointed at is the same element, its actions still there, and
    // stays the same once the pointer has left it.
    const tall = await chat.locator('[data-msg="tall#0"]').elementHandle();
    const arrives = (i) => page.evaluate(async ([ID, i]) => {
      const [{ render }, { chat }] = await Promise.all([import('/src/app.ts'), import('/src/chat.ts')]);
      chat.threads.set(ID, [...chat.threads.get(ID), { type: 'posted', id: `new${i}`, at: Date.now(), file: `new${i}.md`, text: 'New' }]);
      render();
    }, [ID, i]);
    await arrives(1);
    await chat.locator('[data-msg="new1#0"]').waitFor({ state: 'attached' });
    await page.waitForTimeout(300);
    await mustShow(chat, 'tall#0', 'as a message arrives');
    await page.mouse.move(4, 4);
    await arrives(2);
    await chat.locator('[data-msg="new2#0"]').waitFor({ state: 'attached' });
    if (!await tall.evaluate((m) => m.isConnected)) failed.push(`${name}: a message pointed at was replaced as another arrived`);
    await pointAt(chat, 'after messages arrived');
    const mid = (await chat.evaluate(onScreen)).find((m) => m.key === 'tall#0');
    await page.mouse.move(mid.x, mid.y);

    // The chat scrolls under a still pointer, up and down again.
    for (const px of [-60, 60]) {
      for (let i = 0; i < 4; i++) { await page.mouse.wheel(0, px); await page.waitForTimeout(16); }
      await page.waitForTimeout(500);
      await mustShow(chat, 'tall#0', `scrolled ${px < 0 ? 'up' : 'down'} under a still pointer`);
    }

    await chat.evaluate((t) => { t.scrollTop -= t.querySelector('[data-msg="tall#0"]').getBoundingClientRect().height; });
    await page.waitForTimeout(500);
    await wheelUp(60);
    // Pressed in the page: a click from outside scrolls the chat to it first.
    await chat.locator('.thread-bar').first().evaluate((bar) => bar.click());
    const thread = page.locator('.thread-panel .thread-list');
    await thread.locator('[data-msg="ask#0"]').waitFor();
    // Its first message starts right under the list's top, with its actions in view: they stay there.
    await thread.evaluate((t) => { t.scrollTop = 0; });
    await page.waitForTimeout(300);
    const first = thread.locator('[data-msg="ask"]');
    const place = () => first.locator(':scope > .who > .who-tools').evaluate((t) => t.getBoundingClientRect().top - t.closest('.thread-list').getBoundingClientRect().top);
    const [rest, m] = [await place(), await first.boundingBox()];
    await page.mouse.move(m.x + m.width / 2, m.y + m.height / 2);
    await mustShow(thread, 'ask', 'at the top of a thread');
    if (rest >= 0 && await place() !== rest) failed.push(`${name}: actions in view moved from ${rest} to ${await place()}`);
    ranAtRest += rest >= 0 && rest < 24 ? 1 : 0;
    await thread.evaluate((t) => { t.scrollTop = t.scrollHeight; });
    await pointAt(thread, 'in a thread');
    await page.locator('.composer-wrap .vc-text').first().press('Escape');
    await page.locator('.thread-panel').waitFor({ state: 'detached' });
    await page.mouse.move(4, 4);
    await pointAt(chat, 'after closing a thread');

    // The list's top cuts through a message's actions: pointed at directly, they stay there and take the press.
    await page.mouse.move(4, 4);
    const menu = chat.locator('[data-msg="tall#0"] .msg-menu');
    await chat.evaluate((t) => { t.scrollTop += t.querySelector('[data-msg="tall#0"] .who-tools').getBoundingClientRect().top - t.getBoundingClientRect().top + 8; });
    await page.waitForTimeout(500);
    const [part, away] = await menu.evaluate((d) => {
      const r = d.querySelector('summary').getBoundingClientRect(), m = d.closest('.msg').getBoundingClientRect(), top = d.closest('.thread').getBoundingClientRect().top;
      return [{ x: r.x + r.width / 2, y: (Math.max(r.top, top) + r.bottom) / 2, cut: r.top < top && r.bottom > top + 4 }, { x: m.x + m.width / 2, y: m.y + 200 }];
    });
    assert.ok(part.cut, `${name}: the list's top cuts through the actions`);
    await page.mouse.move(part.x, part.y);
    await page.waitForTimeout(200);
    if (out) await page.screenshot({ path: `${out}/${engine.name()}-${width}-cut${process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : ''}.png` });
    await page.mouse.down();
    await page.mouse.up();
    await page.waitForTimeout(300);
    if (!await menu.evaluate((d) => d.open)) failed.push(`${name}: a press on actions cut by the list's top opened nothing`);
    await page.keyboard.press('Escape');
    await page.mouse.move(away.x, away.y);
    await mustShow(chat, 'tall#0', 'on from its cut actions to the message');

    await wheelUp(480);
    await pointAt(chat, 'after scrolling up');
    assert.deepEqual(errors, [], `${name}: no page errors`);
  } finally { await browser.close(); }
}
await Promise.all([chromium, webkit].flatMap((engine) => [1440, 800].map((width) => run(engine, width))));
assert.ok(ranAtRest > 0, 'a message had its actions in view, near the top');
assert.equal(failed.length, 0, `${failed.length} times a message's actions didn't show on screen:\n${failed.join('\n')}`);
console.log('ok');
