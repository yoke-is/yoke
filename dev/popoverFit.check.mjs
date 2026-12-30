// Headless check, in Chromium and WebKit, that the chat popover a drag opens keeps its composer on
// screen: a selection near the foot of a desktop window, one that fills it, tight fits and a phone,
// as it opens and once answers arrive. A squeezed thread keeps where the person scrolled it. It says
// nothing about screening secrets.
//   python3 scripts/check-ui.py -- node dev/popoverFit.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const cases = [
  ['desktop, near the foot', { width: 1280, height: 800 }, { left: 200, top: 640, right: 700, bottom: 780 }],
  ['desktop, the whole window', { width: 1280, height: 800 }, { left: 0, top: 0, right: 1280, bottom: 800 }],
  ['desktop, short window', { width: 1280, height: 420 }, { left: 200, top: 150, right: 700, bottom: 300 }],
  // Just enough room on one side for the popover as it opens, not for what comes later.
  ['desktop, just room below', { width: 1280, height: 800 }, { left: 200, top: 0, right: 700, bottom: 588 }, 'below'],
  ['desktop, just room above', { width: 1280, height: 800 }, { left: 200, top: 212, right: 700, bottom: 790 }, 'above'],
  // A pixel or two short of room below once its border counts: it must not open there and scroll.
  ['desktop, a border short of room below', { width: 1280, height: 800 }, { left: 200, top: 0, right: 700, bottom: 591 }],
  ['phone, near the foot', { width: 390, height: 844 }, { left: 20, top: 700, right: 370, bottom: 830 }],
  ['phone, the whole window', { width: 390, height: 844 }, { left: 0, top: 0, right: 390, bottom: 844 }],
];
for (const [engine, browser] of [
  ['chromium', await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) })],
  ['webkit', await webkit.launch({ headless: true })],
]) try {
  for (const [place, viewport, sel, beside] of cases) {
    const name = `${engine}, ${place}`;
    const page = await browser.newPage({ viewport });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(async (sel) => {
      const { state } = await import('/src/app.ts');
      const { openPopover } = await import('/src/drag/popover.ts');
      openPopover(state.projects[0], sel, '[Selected in Yoke]\n[REDACTED SECRET] and some words', () => {});
    }, sel);
    const pop = page.locator('.yk-pop');
    const send = pop.locator('.vc-send');
    await send.waitFor();
    await page.waitForTimeout(200);
    const text = await pop.innerText();
    assert.doesNotMatch(text, /screened|may miss secrets/, `${name}: no screening copy`);
    const reachable = async (when) => {
      for (const [what, loc] of [['the message field', pop.locator('.vc-text').first()], ['Send', send]]) {
        const box = await loc.boundingBox();
        assert.ok(box, `${name}, ${when}: ${what} is drawn`);
        assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width + 0.5 && box.y + box.height <= viewport.height + 0.5,
          `${name}, ${when}: ${what} is on screen (${JSON.stringify(box)})`);
        // Nothing of the popover clips it: what is drawn at its middle is it.
        const hit = await loc.evaluate((el) => {
          const r = el.getBoundingClientRect();
          const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return at === el || el.contains(at);
        });
        assert.ok(hit, `${name}, ${when}: ${what} can be pressed`);
      }
    };
    await reachable('as it opens');
    const spare = await pop.evaluate((el) => el.clientHeight - el.scrollHeight);
    assert.ok(spare >= 0, `${name}: nothing to scroll as it opens (${spare}px)`);
    if (beside) {
      // It opens next to the selection, so what follows tests a tight fit there.
      const box = await pop.boundingBox();
      const at = beside === 'below' ? box.y - sel.bottom : sel.top - (box.y + box.height);
      assert.ok(Math.abs(at - 8) < 1, `${name}: opens ${beside} the selection (${at}px away)`);
    }
    await page.screenshot({ path: `${out}/${name.replace(/[^a-z]+/g, '-')}.png` });
    // Replies and a failed send arrive later: the thread gets room to show them, and the composer
    // stays where it can be pressed, with no scrolling.
    await pop.evaluate((el) => {
      const thread = el.querySelector('.yk-pop-thread');
      thread.hidden = false;
      thread.replaceChildren(Object.assign(document.createElement('div'), { className: 'msg', style: 'height: 600px', textContent: 'A long answer' }));
      const failed = [...el.querySelectorAll('p.muted')].find((p) => p.hidden);
      failed.textContent = 'Couldn’t ask “What is this?”: Yoke couldn’t reach the agent. Try again.';
      failed.hidden = false;
    });
    await page.waitForTimeout(200);
    await reachable('once an answer and a failed send arrived');
    const shown = await pop.locator('.yk-pop-thread').evaluate((el) => el.getBoundingClientRect().height);
    assert.ok(shown >= 60, `${name}: the thread shows its answer (${shown}px)`);
    await page.screenshot({ path: `${out}/${name.replace(/[^a-z]+/g, '-')}-grown.png` });
    assert.deepEqual(errors, [], `${name}: no page errors`);
    await page.close();
    console.log(`${name}: composer on screen and reachable`);
  }
  {
    // A thread squeezed below its full height, scrolled to its newest answer, stays there while
    // the popover updates around it (the waiting time ticks, a line changes).
    const name = `${engine}, a squeezed thread`;
    // The app's smallest window, with a draft of several lines: the thread gets less than its 320px.
    const page = await browser.newPage({ viewport: { width: 1280, height: 520 } });
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(async () => {
      const { state } = await import('/src/app.ts');
      const { openPopover } = await import('/src/drag/popover.ts');
      openPopover(state.projects[0], { left: 200, top: 100, right: 700, bottom: 150 }, '[Selected in Yoke]\nwords', () => {});
    });
    const pop = page.locator('.yk-pop');
    await pop.locator('.vc-send').waitFor();
    // Past the opening question, which redraws the thread once it is recorded.
    await page.waitForTimeout(2500);
    await pop.evaluate((el) => {
      const thread = el.querySelector('.yk-pop-thread');
      thread.hidden = false;
      thread.replaceChildren(...Array.from({ length: 30 }, (_, i) => Object.assign(document.createElement('p'), { textContent: `Answer line ${i + 1}` })));
    });
    await pop.locator('.vc-text').first().click();
    // Shift+Enter between lines: a plain Enter would send it.
    const draft = ['A draft', 'of several', 'lines', 'still', 'being', 'written'];
    for (const [i, line] of draft.entries()) {
      if (i) await page.keyboard.press('Shift+Enter');
      await page.keyboard.insertText(line);
    }
    assert.match(await pop.locator('.vc-text').first().innerText(), /A draft[\s\S]*written/, `${name}: the draft is still in the field`);
    await page.waitForTimeout(200);
    const before = await pop.evaluate((el) => {
      const thread = el.querySelector('.yk-pop-thread');
      thread.scrollTop = thread.scrollHeight;
      return { top: thread.scrollTop, shown: thread.clientHeight, whole: thread.scrollHeight };
    });
    assert.ok(before.shown < 320 && before.shown < before.whole && before.top > 0, `${name}: the thread is squeezed and scrolled (${JSON.stringify(before)})`);
    for (let i = 0; i < 3; i++) {
      await pop.evaluate((el, i) => { el.querySelector('.yk-pop-head b').textContent = `Ask about ${i}`; }, i);
      await page.waitForTimeout(150);
    }
    const after = await pop.evaluate((el) => {
      const thread = el.querySelector('.yk-pop-thread');
      return { top: thread.scrollTop, ours: thread.textContent.includes('Answer line 30') };
    });
    assert.ok(after.ours, `${name}: nothing redrew the thread while it was measured`);
    assert.equal(after.top, before.top, `${name}: the thread keeps its scroll`);
    await page.close();
    console.log(`${name}: keeps its scroll`);
  }
} finally {
  await browser.close();
}
