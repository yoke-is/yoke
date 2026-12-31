// Headless check of a long channel with an old question still waiting on the person: opening it draws
// the newest 30 messages, the question's red mark stands at the top of the rail, and pressing it goes
// to the question. New messages then goes to the end, and the gray dot at the top of the rail takes
// the reader back to exactly where they were, though the messages there were no longer drawn.
//   python3 scripts/check-ui.py --timeout 300 -- node dev/oldQuestion.check.mjs [OUT_DIR]
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright-core';
import { ID, record } from './threadFixture.mjs';

const EVENTS = 3_000;
const OLD = 100;
/** The thread scrolls by whole pixels, so putting the reader back can be half a pixel off, twice. */
const ROUNDING_PX = 1.5;
const out = process.argv[2] ?? null;
if (out) mkdirSync(out, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';

// Posts of very different heights; nobody writes after the question, so it still waits.
const from = Date.now() - EVENTS * 60_000;
const events = Array.from({ length: EVENTS }, (_, i) => ({
  type: 'posted', id: `n${i}`, at: from + i * 60_000, file: `n${i}.md`,
  text: i === OLD ? '<!-- yoke:needs-answer -->\nShould the harbour lights stay on tonight?' : Array.from({ length: 1 + (i % 6) }, (_, k) => `Update ${i}, part ${k}. ${'The work goes on. '.repeat(1 + (i % 4) * 4)}`).join('\n\n'),
}));

for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(30_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(([key, json]) => { if (!localStorage.getItem(key)) localStorage.setItem(key, json); }, [`yoke-mock-thread-${ID}`, JSON.stringify(events)]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const list = 'main.chat .thread';
    await page.locator(`${list} [data-msg^="n${EVENTS - 1}#"]`).waitFor({ state: 'attached' });
    const drawn = () => page.evaluate((list) => new Set([...document.querySelectorAll(`${list} [data-msg^="n"]`)].map((m) => m.dataset.msg.split('#')[0])).size, list);
    const place = () => page.evaluate((list) => {
      const t = document.querySelector(list), top = t.getBoundingClientRect().top;
      const m = [...t.querySelectorAll('[data-msg]')].find((m) => m.getBoundingClientRect().bottom > top);
      return { msg: m?.dataset.msg, offset: m ? m.getBoundingClientRect().top - top : null, fromEnd: t.scrollHeight - t.scrollTop - t.clientHeight };
    }, list);
    const onRail = (selector) => page.locator(selector).evaluate((m) => { const b = m.getBoundingClientRect(); return b.top + b.height / 2 - m.closest('.rail').getBoundingClientRect().top; });

    const opened = await drawn();
    const mark = page.locator('.rail-answer:not(.mention)[aria-label*="harbour lights"]');
    await mark.waitFor();
    if (out) await page.screenshot({ path: join(out, `old-question-${name}-${tag}.png`) });
    const markY = await onRail('.rail-answer:not(.mention)');
    console.log(`${name}: ${opened} messages drawn on opening; the question's mark is ${markY}px down the rail`);
    assert.equal(opened, 30, 'only the newest messages are drawn');
    assert.ok(markY < 20, 'the mark is at the top of the rail');

    await mark.click();
    const question = page.locator(`${list} .shown[data-msg^="n${OLD}"]`);
    await question.waitFor();
    const seen = await question.evaluate((m) => { const a = m.getBoundingClientRect(), b = m.closest('.thread').getBoundingClientRect(); return a.top >= b.top - 1 && a.bottom <= b.bottom + 1; });
    assert.ok(seen, 'the question is on screen');
    const around = await drawn();
    assert.ok(around <= 100, `a page is drawn around it (${around})`);

    // Read on a little way with the wheel, then go to the end and back.
    const box = await page.locator(list).boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let i = 0; i < 5; i++) { await page.mouse.wheel(0, 97); await page.waitForTimeout(40); }
    await page.waitForTimeout(600);
    await record(page, { type: 'posted', id: 'late', at: Date.now(), file: 'late.md', text: 'Something new.' });
    const pill = page.locator('.chat-new-messages');
    await pill.waitFor();
    const reading = await place();
    await pill.click();
    const dot = page.locator('.rail .rail-back');
    await dot.waitFor();
    await page.waitForFunction((list) => { const t = document.querySelector(list); return t.scrollHeight - t.scrollTop - t.clientHeight <= 1; }, list);
    const atEnd = await drawn();
    const dotY = await onRail('.rail .rail-back'), redY = await onRail('.rail-answer:not(.mention)');
    if (out) await page.screenshot({ path: join(out, `old-place-${name}-${tag}.png`) });
    assert.ok(atEnd <= 30, `the end draws only the newest messages again (${atEnd})`);
    assert.ok(dotY - redY >= 12, `the dot is clear of the question's mark (${dotY} and ${redY})`);
    await dot.click();
    await page.locator(`${list} [data-msg="${reading.msg}"]`).waitFor({ state: 'attached' });
    const back = await place();
    await page.waitForTimeout(5_000);
    const later = await place();
    console.log(`${name}: ${JSON.stringify({ reading, atEnd, dotY, redY, back, later })}`);
    for (const p of [back, later]) {
      assert.equal(p.msg, reading.msg, 'back at the message that was being read');
      assert.ok(Math.abs(p.offset - reading.offset) <= ROUNDING_PX, `at the same offset (${p.offset} and ${reading.offset})`);
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
console.log('old question check passed');
