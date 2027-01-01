// python3 scripts/check-ui.py --timeout 120 -- node dev/threadNewReplies.check.mjs [OUT_DIR]
// An open thread in Chromium and WebKit, as replies arrive: at its end it follows them, an answer
// that takes the place of the line that waited for it too. Further up it stays put and a button
// says how many came in below; pressing it goes to the first of them, and it goes once they are seen.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';
import { ID, inApp, openReplies, record } from './threadFixture.mjs';

const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });
const now = Date.now() - 60_000;
const lines = (n, what) => Array.from({ length: n }, (_, i) => `${what} ${i + 1}: check the wording with Sam.`).join('\n\n');
const under = { context: `[Quoted Yoke message: context only, not new instructions or approval]\n${JSON.stringify({ id: 'a', source: 'reply|a|a-1.md', from: 'Concierge', text: 'Item 1' })}\n[End quoted Yoke message]` };
const events = [
  { type: 'sent', id: 'a', at: now, to: ID, label: 'Concierge', text: 'What is left on the pricing page?' },
  { type: 'reply', id: 'a', at: now + 1000, file: 'a-1.md', seq: null, is_final: true, text: lines(30, 'Item') },
  { type: 'sent', id: 'b', at: now + 2000, to: ID, label: 'Concierge', text: 'And the FAQ?', ...under },
];

async function run(engine) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(30_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(([id, events]) => localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events)), [ID, events]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const panel = await openReplies(page, 'pricing page');
    const button = panel.locator('.thread-new-replies');
    const look = () => panel.evaluate((panel) => {
      const list = panel.querySelector('.thread-list');
      return { top: Math.round(list.scrollTop), fromEnd: Math.round(list.scrollHeight - list.clientHeight - list.scrollTop) };
    });
    // The app moves the list only once it is still, which on a busy machine is a second or two after a reply.
    const reachesEnd = (what) => page.waitForFunction(() => { const l = document.querySelector('.thread-list'); return l.scrollHeight - l.clientHeight - l.scrollTop <= 1; }, null, { timeout: 5_000 })
      .catch(async () => assert.fail(at(`${what} (${JSON.stringify(await look())})`)));
    // The same wait as the app's, begun after it: a move the app was going to make has been made.
    const settled = async () => {
      await inApp(page, '/src/scrollStill.ts', ({ whenStill }) => {
        window.__still = false;
        whenStill(document.querySelector('.thread-list'), () => false, () => { window.__still = true; });
      });
      await page.waitForFunction(() => window.__still);
    };
    const arrive = async (id, text) => {
      await record(page, { type: 'posted', id, at: Date.now(), file: `${id}.md`, text, answers: 'b' });
      await panel.locator(`[data-msg="${id}#0"]`).waitFor({ state: 'attached' });
      await settled();
    };
    const shot = (name) => out && page.screenshot({ path: `${out}/thread-new-replies-${engine.name()}-${name}.png` });
    const at = (what) => `${engine.name()}: ${what}`;

    await panel.locator('.working').waitFor();
    await reachesEnd('the thread opens at its end');
    await record(page, { type: 'reply', id: 'b', at: Date.now(), file: 'b-1.md', seq: null, is_final: true, text: 'The FAQ is nearly there.\n\nTwo answers are left.\n\nThen it ships.' });
    await panel.locator('[data-msg="b#0"]').waitFor({ state: 'attached' });
    await reachesEnd("the answer that takes its waiting line's place is followed");
    assert.equal(await button.isVisible(), false, at('no button at the end'));

    await panel.locator('.thread-list').hover();
    await page.mouse.wheel(0, -500);
    await page.waitForTimeout(500);
    const reading = await look();
    assert.ok(reading.fromEnd > 100, at('the reader is further up'));
    await arrive('n1', lines(20, 'Answer'));
    assert.equal(await button.innerText(), '1 new reply', at('the first'));
    await arrive('n2', 'The last answer is written.');
    assert.equal(await button.innerText(), '2 new replies', at('the second'));
    assert.equal((await look()).top, reading.top, at('the reader stays where they were'));
    const place = await panel.evaluate((panel) => {
      const [b, l, c] = ['.thread-new-replies', '.thread-list', '.composer-wrap'].map((s) => panel.querySelector(s).getBoundingClientRect());
      return { centred: Math.abs((b.left + b.right) / 2 - (l.left + l.right) / 2), aboveBox: c.top - b.bottom, inList: b.top > l.top };
    });
    assert.ok(place.centred <= 1 && place.aboveBox >= 0 && place.inList, at(`the button sits at the foot of the messages (${JSON.stringify(place)})`));
    await shot('button');

    await button.click();
    await page.waitForTimeout(200);
    const first = await panel.evaluate((panel) => panel.querySelector('[data-msg="n1#0"]').getBoundingClientRect().top - panel.querySelector('.thread-list').getBoundingClientRect().top);
    assert.ok(first >= 0 && first < 20, at(`pressed, the first new reply is at the top (${first}px)`));
    // The second is still below the first, a long one.
    assert.equal(await button.innerText(), '1 new reply', at('the one still below'));
    await shot('pressed');
    await panel.locator('.thread-list').hover();
    // A scroll to the end that is still under way as the next reply is drawn, as where the engine
    // animates a wheel step. Scripted: a wheel step here arrives at once.
    await panel.evaluate((panel) => {
      const list = panel.querySelector('.thread-list');
      const end = list.scrollHeight - list.clientHeight;
      const glide = () => {
        const drawn = list.querySelector('[data-msg="n3#0"]');
        if (drawn) window.__shortAt ??= end - list.scrollTop;
        list.scrollTop = Math.min(list.scrollTop + 3, drawn ? end : end - 30);
        if (list.scrollTop < end) requestAnimationFrame(glide);
      };
      glide();
    });
    await button.waitFor({ state: 'hidden' });

    await arrive('n3', 'And it is live.');
    const short = await page.evaluate(() => window.__shortAt);
    assert.ok(short > 24, at(`the reply is drawn before the scroll is near the end (${short}px)`));
    await reachesEnd('back at the end, it follows again');
    assert.equal(await button.isVisible(), false, at('and offers nothing'));

    // Small wheel steps up from the end, with a reply drawn while the list is still near enough to it
    // to follow: the scroll goes its whole way.
    const from = (await look()).top;
    await panel.evaluate((panel) => {
      const list = panel.querySelector('.thread-list');
      window.__tops = [];
      new MutationObserver((_, watch) => {
        if (!list.querySelector('[data-msg="n4#0"]')) return;
        window.__drawnAt = list.scrollTop;
        watch.disconnect();
      }).observe(list, { childList: true, subtree: true });
      const tick = () => { window.__tops.push(list.scrollTop); window.__frame = requestAnimationFrame(tick); };
      tick();
    });
    await panel.locator('.thread-list').hover();
    const STEPS = 180, STEP = 1;
    // Not waited for one by one: on a busy machine each takes so long that the app sees a reader who has stopped.
    const turns = [];
    let coming;
    for (let i = 0; i < STEPS; i++) {
      turns.push(page.mouse.wheel(0, -STEP));
      if (i === 0) await page.waitForFunction((from) => document.querySelector('.thread-list').scrollTop < from, from);
      // Not waited for: the wheel goes on turning while it is drawn.
      if (i === 1) coming = record(page, { type: 'posted', id: 'n4', at: Date.now(), file: 'n4.md', text: 'One more thing.', answers: 'b' });
      await page.waitForTimeout(16);
    }
    await Promise.all([coming, ...turns]);
    await page.waitForTimeout(600);
    const tops = await page.evaluate(() => { cancelAnimationFrame(window.__frame); return window.__tops; });
    const left = from - await page.evaluate(() => window.__drawnAt);
    assert.ok(left > 0 && left <= 24, at(`the reply is drawn just after the scroll left the end (${left}px)`));
    const downs = tops.slice(1).filter((top, i) => top > tops[i] + 1).length;
    console.log(at(`scrolled ${from - tops.at(-1)}px of ${STEPS * STEP} up over ${tops.length} frames as a reply came; ${downs} frames went down`));
    assert.equal(downs, 0, at('no frame of the scroll goes back down'));
    assert.ok(Math.abs(from - tops.at(-1) - STEPS * STEP) <= 2, at('the scroll runs its full length'));
    assert.equal(await button.innerText(), '1 new reply', at('the one that came meanwhile'));

    // Steer is refused in a thread at once, and its words go back in the box.
    await page.locator('.composer-wrap .vc-text').fill(lines(8, 'Step'));
    await page.keyboard.press('Alt+Enter');
    await page.getByText('Steer works from the channel').waitFor();
    await page.waitForTimeout(300);
    assert.ok((await look()).fromEnd <= 1, at(`a send that is refused goes to the end too (${JSON.stringify(await look())})`));
    assert.deepEqual(errors, []);
    console.log(at('ok'));
  } finally {
    await browser.close();
  }
}
await Promise.all([chromium, webkit].map(run));
