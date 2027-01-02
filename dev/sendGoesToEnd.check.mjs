// python3 scripts/check-ui.py --timeout 300 [--base origin/main] -- node dev/sendGoesToEnd.check.mjs [OUT_DIR]
// Sending from further up, in an open thread and in the channel, in Chromium and WebKit: the view
// goes to the end, even from under a scroll still moving up, and stays there as the answer comes.
// Without a send, what comes in never moves it. With OUT_DIR, records each as a video.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';
import { ID, openReplies, record } from './threadFixture.mjs';

const out = process.argv[2];
const tag = process.env.SHOT_TAG ?? 'after';
if (out) mkdirSync(out, { recursive: true });
const now = Date.now() - 600_000;
const lines = (n, what) => Array.from({ length: n }, (_, i) => `${what} ${i + 1}: check the wording with Sam.`).join('\n\n');
const events = [
  // The person's own, which never fold: agents' posts would, and leave nothing to scroll.
  ...Array.from({ length: 12 }, (_, i) => ({ type: 'sent', id: `p${i}`, at: now + i, to: ID, label: 'Concierge', text: lines(4, `Step ${i + 1}.`) })),
  { type: 'sent', id: 'a', at: now + 1000, to: ID, label: 'Concierge', text: 'What is left on the pricing page?' },
  { type: 'reply', id: 'a', at: now + 2000, file: 'a-1.md', seq: null, is_final: true, text: lines(30, 'Item') },
];
const size = { width: 1280, height: 800 };

async function run(engine, where) {
  const at = (what) => `${engine.name()}, ${where}: ${what}`;
  const browser = await engine.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: size, ...(out ? { recordVideo: { dir: out, size } } : {}) });
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(([id, events]) => localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events)), [ID, events]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.thread [data-msg="a"]').waitFor({ state: 'attached' });
    const inThread = where === 'thread';
    if (inThread) await openReplies(page, 'pricing page');
    const list = inThread ? '.thread-panel .thread-list' : 'main.chat .thread';
    const box = page.locator(inThread ? '.thread-panel .vc-text' : 'main.chat .vc-text');
    const look = () => page.evaluate((list) => {
      const l = document.querySelector(list);
      return { top: Math.round(l.scrollTop), fromEnd: Math.round(l.scrollHeight - l.clientHeight - l.scrollTop) };
    }, list);
    const arrive = async (event, says) => {
      await record(page, { at: Date.now(), ...event });
      await page.locator(list, { hasText: says }).waitFor();
      await page.waitForTimeout(600);
    };
    const up = async () => {
      await page.locator(list).hover();
      for (let i = 0; i < 20; i++) { await page.mouse.wheel(0, -30); await page.waitForTimeout(16); }
      await page.waitForTimeout(600);
      const reading = await look();
      assert.ok(reading.fromEnd > 300, at(`the reader is further up (${JSON.stringify(reading)})`));
      return reading;
    };
    /** The id the mock gave what was sent. */
    const sentId = (text) => page.evaluate(async ([id, text]) => {
      const { chat } = await import('/src/chat.ts');
      return chat.threads.get(id).findLast((e) => e.type === 'sent' && e.text === text).id;
    }, [ID, text]);
    const under = inThread ? { answers: 'a' } : {};
    await page.waitForTimeout(500);

    const reading = await up();
    await arrive({ type: 'posted', id: 'n1', file: 'n1.md', text: 'Someone else wrote this.', ...under }, 'Someone else wrote this.');
    assert.equal((await look()).top, reading.top, at('without a send, what comes in leaves the reader where they are'));

    await box.fill('Is the FAQ done too?');
    await page.waitForTimeout(600);
    await box.press('Enter');
    await page.locator(list, { hasText: 'Is the FAQ done too?' }).waitFor();
    // Less than the chat's own 4 s redraw.
    await page.waitForTimeout(1000);
    const sent = await look();
    // The answer comes before anything is asserted, so a recording of a failure shows it too.
    const first = await sentId('Is the FAQ done too?');
    await arrive({ type: 'reply', id: first, file: `${first}.md`, seq: null, is_final: true, text: lines(8, 'Answer') }, inThread ? 'Answer 8' : '1 reply');
    await page.waitForTimeout(1000);
    const answered = await look();
    console.log(at(`from the end: ${reading.fromEnd}px reading, ${sent.fromEnd}px sent, ${answered.fromEnd}px answered`));
    assert.ok(sent.fromEnd <= 1, at(`sending goes to the end (${JSON.stringify(sent)})`));
    assert.ok(answered.fromEnd <= 1, at(`the answer is followed (${JSON.stringify(answered)})`));

    // A smooth scroll up is still moving when Send is pressed. Each lands elsewhere in it.
    for (const [n, into] of [20, 60, 120, 200].entries()) {
      const text = n ? `And the footer, part ${n}?` : 'And the footer?';
      await box.fill(text);
      const from = (await look()).top;
      await page.evaluate((list) => document.querySelector(list).scrollBy({ top: -600, behavior: 'smooth' }), list);
      await page.waitForFunction(([list, top]) => document.querySelector(list).scrollTop < top, [list, from - into], { polling: 'raf' });
      // As from a wheel or trackpad: the list has just had a step of theirs.
      await page.evaluate((list) => document.querySelector(list).dispatchEvent(new WheelEvent('wheel', { deltaY: -30, bubbles: true })), list);
      await box.press('Enter');
      await page.locator(list, { hasText: text }).waitFor();
      await page.waitForTimeout(1000);
      const moving = await look();
      assert.ok(moving.fromEnd <= 1, at(`sending ${into}px into a scroll goes to the end (${JSON.stringify(moving)})`));
    }

    // Up again after the send, the answer leaves them there.
    const again = await up();
    const second = await sentId('And the footer?');
    await arrive({ type: 'reply', id: second, file: `${second}.md`, seq: null, is_final: true, text: 'The footer is done.' }, inThread ? 'The footer is done.' : 'And the footer?');
    assert.equal((await look()).top, again.top, at('the answer leaves a reader who went up again where they are'));
    assert.deepEqual(errors, []);
    console.log(at('ok'));
    return null;
  } catch (e) {
    return e;
  } finally {
    const page = browser.contexts()[0]?.pages()[0];
    await browser.contexts()[0]?.close();
    if (out) await page?.video()?.saveAs(`${out}/send-${where}-${engine.name()}-${tag}.webm`).catch((e) => console.log(at(`no recording: ${e.message}`)));
    await browser.close();
  }
}
const failed = (await Promise.all([chromium, webkit].flatMap((engine) => ['thread', 'channel'].map((where) => run(engine, where))))).filter(Boolean);
for (const e of failed) console.error(e.message);
process.exit(failed.length ? 1 : 0);
