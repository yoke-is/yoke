// Typing a reply that wraps over several lines, with the message it answers quoted on top of the box:
// at the newest message, the chat stays on it as each line takes room, and a redraw then moves nothing.
// Further up, the messages being read don't move at all. In the channel and in an open thread.
//   python3 scripts/check-ui.py --timeout 600 -- node dev/replyBoxGrows.check.mjs [OUT_DIR]
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { seedThread, record } from './threadFixture.mjs';

const out = process.argv[2] ?? null;
if (out) await mkdir(out, { recursive: true });
const LINES = 'Some words that go on for long enough that the message box has to wrap them. '.repeat(5);
// One line of the box is 21 px, and a first one also takes up the placeholder's odd pixels.
const LINE_PX = 24;
const failures = [];

/** From the end, a scroll up that is still moving as the box takes more lines runs its full length. */
async function scrollAway(page, view, name) {
  const FAR = 600;
  const box = await page.locator(view).boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + 100);
  for (const how of ['smooth', 'wheel']) {
    await page.evaluate((view) => { const t = document.querySelector(view); t.scrollTop = t.scrollHeight; }, view);
    await page.waitForTimeout(400);
    // By a message, not `scrollTop`: older ones are drawn above a reader who left the end.
    await page.evaluate((view) => { const m = [...document.querySelectorAll(`${view} [data-msg]`)].at(-1); const from = m.getBoundingClientRect().top; window.__went = () => Math.round(m.getBoundingClientRect().top - from); }, view);
    const grow = () => page.keyboard.insertText('Some more words that go on for long enough that the message box has to wrap them again and again. ');
    const before = await page.evaluate((view) => document.querySelector(view).clientHeight, view);
    if (how === 'smooth') {
      // As a scroll key's or a trackpad's: their input, then a glide.
      await page.evaluate(([view, far]) => { const t = document.querySelector(view); t.dispatchEvent(new WheelEvent('wheel', { deltaY: -1 })); t.scrollBy({ top: -far, behavior: 'smooth' }); }, [view, FAR]);
      await grow();
    } else for (let i = 0; i < 10; i++) {
      await page.mouse.wheel(0, -FAR / 10);
      if (i === 0 || i === 4) await grow();
      await page.waitForTimeout(16);
    }
    await page.waitForTimeout(1500);
    const [went, after] = await page.evaluate((view) => [window.__went(), document.querySelector(view).clientHeight], view);
    console.log(`${name}, ${how} scroll of ${FAR} px as the box grew ${before - after} px: went ${went} px`);
    assert.ok(before - after >= 20, `${name}: the box didn't grow during the ${how} scroll, so this tests nothing`);
    assert.ok(Math.abs(went - FAR) < 2, `${name}: a ${how} scroll of ${FAR} px went ${went} px`);
    // Room for the box to grow again.
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText('Some words. ');
    await page.waitForTimeout(300);
  }
}

async function check(engine, where, up) {
  const name = `${engine.name()}, ${where}, ${up ? `${up} px up` : 'at the end'}`;
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(60_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.route('**/dev/voice-events.json*', (r) => r.fulfill({ contentType: 'application/javascript', body: 'export default [];' }));
    await seedThread(page, [], { answered: true });
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&voice&signedin=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.thread [data-msg]').first().waitFor({ state: 'attached' });
    const reply = (id) => page.evaluate(async (id) => {
      const [{ replyTo }, { selectedProject }] = await Promise.all([import('/src/components/composer.ts'), import('/src/app.ts')]);
      replyTo(selectedProject(), { id, source: id, from: 'Concierge', text: 'Answer 148, first paragraph.' });
    }, id);
    const inThread = where === 'thread';
    const view = inThread ? '.thread-panel .thread-list' : '.thread';
    if (inThread) {
      await record(page, { type: 'reply', id: 'q148', at: Date.now(), file: 'long.md', seq: null, is_final: true, text: Array.from({ length: 60 }, (_, i) => `Line ${i} of a long answer.`).join('\n\n') });
      await reply('q148');
      await page.locator(view).waitFor();
      await page.waitForTimeout(500);
      await reply('q148');
    } else {
      // A message with no thread of its own is quoted in the channel's box.
      await reply('no-thread');
    }
    await page.locator('.composer-wrap .reply-quote').waitFor();
    await page.evaluate(([view, up]) => { const t = document.querySelector(view); t.scrollTop = t.scrollHeight - t.clientHeight - up; }, [view, up]);
    await page.waitForTimeout(800);
    await page.locator('.composer-wrap .vc-text').last().click();
    // Read just after each frame's layout, as it is painted.
    await page.evaluate((view) => {
      const t = document.querySelector(view);
      const box = t.getBoundingClientRect();
      const m = [...t.querySelectorAll('[data-msg]')].findLast((m) => m.getBoundingClientRect().top < box.top + t.clientHeight / 3);
      const frames = (window.__frames = []);
      const painted = new MessageChannel();
      painted.port1.onmessage = () => frames.push({ msg: m.getBoundingClientRect().top - box.top, height: t.clientHeight, fromEnd: t.scrollHeight - t.scrollTop - t.clientHeight });
      const step = () => { painted.port2.postMessage(null); requestAnimationFrame(step); };
      requestAnimationFrame(step);
    }, view);
    await page.keyboard.type(LINES, { delay: 8 });
    await page.waitForTimeout(200);
    const typed = await page.evaluate(() => window.__frames.length);
    // The redraw that the next message or poll would bring.
    await page.evaluate(async () => (await import('/src/app.ts')).render());
    await page.waitForTimeout(500);
    const frames = await page.evaluate(() => [...window.__frames]);
    if (!up) await scrollAway(page, view, name);
    if (out) await page.screenshot({ path: `${out}/${process.env.SHOT_TAG ?? 'after'}-${engine.name()}-${where}-${up}.png` });
    const moves = frames.slice(1).map((f, i) => Math.abs(f.msg - frames[i].msg));
    const [first, last] = [frames[0], frames[typed - 1]];
    // A frame can be read before its layout is put right: what a person sees lasts for more than one.
    const hidden = Math.max(...frames.slice(1).map((f, i) => Math.min(f.fromEnd, frames[i].fromEnd)));
    console.log(`${name}: view ${first.height} -> ${last.height}, message ${first.msg.toFixed(1)} -> ${last.msg.toFixed(1)} -> ${frames.at(-1).msg.toFixed(1)} after a redraw, biggest move ${Math.max(...moves).toFixed(1)}, furthest from the end ${hidden.toFixed(1)}`);
    assert.ok(first.height - last.height >= 60, `${name}: the box grew by only ${first.height - last.height} px, so this tests nothing`);
    if (up) assert.ok(Math.max(...frames.map((f) => Math.abs(f.msg - first.msg))) < 1.5, `${name}: the message being read moved`);
    else {
      assert.ok(hidden < 2, `${name}: the box hid ${hidden.toFixed(1)} px of the newest message`);
      assert.ok(Math.max(...moves) <= LINE_PX, `${name}: the messages jumped ${Math.max(...moves).toFixed(1)} px at once`);
      assert.ok(Math.abs(frames.at(-1).msg - last.msg) < 1.5, `${name}: a redraw moved the messages`);
    }
    assert.deepEqual(errors, []);
  } catch (e) {
    failures.push(e);
    console.log(`${name} FAILED: ${e.message.split('\n')[0]}`);
  } finally {
    await browser.close();
  }
}

for (const engine of [chromium, webkit]) for (const where of ['channel', 'thread']) for (const up of [0, 400]) await check(engine, where, up);
if (failures.length) throw failures[0];
console.log('a reply box that grows keeps the chat in place');
