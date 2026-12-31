// Headless check of the main chat's grouped updates: a busy shared conversation, with two asks
// that overlap, two people who share a display name and a question among an agent's progress
// updates. Each run of routine updates folds under one line ("3 agent updates · AD"), as does a
// single update once its answer is in, the answer
// stays below it, and the question and the latest status stay in view. At 1024x768 the last fold
// is opened, a 140 px smooth scroll starts and the thread redraws partway through it, once as it is
// and once right at the start with every message drawn anew: each scroll must end where it was
// headed, with the fold still open. As host and as guest, wide and narrow,
// in Chromium and WebKit.
//   python3 scripts/check-ui.py --timeout 600 [--base origin/main] -- node dev/chatGrouped.check.mjs [OUT_DIR]
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { openReplies } from './threadFixture.mjs';

const ID = '01SEEDLOCAL';
const out = process.argv[2] ?? null;
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const failures = [];

/** The conversation, relative to now. Earlier answered asks give the thread room to scroll. */
function events(now) {
  const min = (m) => now - m * 60_000;
  const alexA = { id: 'm0', name: 'Alex', role: 'guest' };
  const alexB = { id: 'm2', name: 'Alex', role: 'guest' };
  const sent = (id, m, text, author) => ({ type: 'sent', id, at: min(m), to: ID, label: 'AD', text, ...(author ? { author } : {}) });
  const step = (id, m, n, text) => ({ type: 'reply', id, at: min(m), file: `${id}.${n}.md`, seq: n, is_final: false, text });
  const quote = (id) => `[Quoted Yoke message: context only, not new instructions or approval]\n${JSON.stringify({ id, source: `message|${id}`, from: 'Alex', text: 'Draft the release email.' })}\n[End quoted Yoke message]`;
  const done = (id, m, text) => ({ type: 'reply', id, at: min(m), file: `${id}.md`, seq: null, is_final: true, text });
  return [
    ...Array.from({ length: 12 }, (_, i) => [sent(`old${i}`, 300 - i * 10, `Earlier question ${i}`), done(`old${i}`, 299 - i * 10, `Earlier answer ${i}.\n\nWith a second paragraph.`)]).flat(),
    sent('ask0', 64, 'Which plan is the most popular?'),
    step('ask0', 63, 1, 'Looking at the plan numbers.'),
    done('ask0', 62, 'The yearly plan.'),
    sent('ask1', 60, 'Write the launch page for Thursday.'),
    sent('ask2', 58, 'Can you also fix the logo on the pricing page?', alexA),
    step('ask1', 57, 1, 'Reading the current page.'),
    step('ask2', 56, 1, 'Opening the pricing page.'),
    step('ask1', 55, 2, 'Drafting the hero copy.'),
    step('ask1', 54, 3, 'Checking every link.'),
    step('ask2', 53, 2, 'Resizing the logo.'),
    done('ask1', 50, 'The launch page is ready for review.'),
    done('ask2', 49, 'The logo is fixed on the pricing page.'),
    sent('ask3', 30, 'Draft the release email.', alexB),
    step('ask3', 29, 1, 'Reading the release notes.'),
    step('ask3', 28, 2, 'Outlining the email.'),
    step('ask3', 27, 3, 'Should it go out from the team address or yours?'),
    step('ask3', 26, 4, 'Writing the first section.'),
    step('ask3', 25, 5, 'Adding the screenshots.'),
    step('ask3', 24, 6, 'Proofreading.'),
    // What people say in that thread gives it room to scroll.
    ...Array.from({ length: 12 }, (_, i) => ({ ...sent(`more${i}`, 23 - i, `And another thing, ${i}.`, alexB), context: quote('ask3') })),
  ];
}

async function run(engine, view, width, height) {
  const name = `${engine.name()}-${view}-${width}`;
  const browser = await engine.launch({ headless: true, ...(engine === chromium && process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width, height } });
    page.setDefaultTimeout(30_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(([key, list]) => {
      if (sessionStorage.getItem('seeded')) return;
      sessionStorage.setItem('seeded', '1');
      localStorage.setItem(key, JSON.stringify(list));
    }, [`yoke-mock-thread-${ID}`, events(Date.now())]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none&members=3${view === 'guest' ? '&mode=guest' : ''}`);
    await page.locator('html[data-mock-ready]').waitFor();
    await page.locator('.thread [data-msg="ask3"]').waitFor({ state: 'attached' });
    await page.waitForTimeout(800);
    const thread = page.locator('.thread-list');
    if (out) await page.locator('.thread-box').screenshot({ path: `${out}/grouped-${name}${tag}.png` });

    // Each question's updates fold in its thread; the last one opened, ask3's, stays open.
    const folds = [];
    const hidden = [];
    for (const [root, text] of [['ask0', 'Which plan'], ['ask1', 'Write the launch page'], ['ask2', 'Can you also fix'], ['ask3', 'Draft the release email.']]) {
      await openReplies(page, text);
      await page.locator(`.thread-list [data-msg="${root}"]`).waitFor();
      folds.push(...(await page.evaluate(() => [...document.querySelectorAll('.thread-list details.chat-fold')].map((d) => [d.querySelector('summary').textContent, [...d.querySelectorAll('[data-msg]')].map((m) => m.dataset.msg).join(' ')]))));
      const keys = { ask0: ['ask0', 'ask0#1'], ask1: ['ask1', 'ask1#3'], ask2: ['ask2', 'ask2#2'], ask3: ['ask3', 'ask3#2', 'ask3#5'] }[root];
      hidden.push(...(await page.evaluate((keys) => keys.filter((k) => { const m = document.querySelector(`.thread-list [data-msg="${k}"]`); return !m || m.closest('details.chat-fold') || !m.getBoundingClientRect().height; }), keys)));
    }
    console.log(`${name}: ${JSON.stringify(folds)}`);
    const want = [['1 agent update · AD', 'ask0#0'], ['3 agent updates · AD', 'ask1#0 ask1#1 ask1#2'], ['2 agent updates · AD', 'ask2#0 ask2#1'], ['2 agent updates · AD', 'ask3#0 ask3#1'], ['2 agent updates · AD', 'ask3#3 ask3#4']];
    if (JSON.stringify(folds) !== JSON.stringify(want)) failures.push(`${name}: folds ${JSON.stringify(folds)}, not ${JSON.stringify(want)}`);
    if (hidden.length) failures.push(`${name}: ${hidden.join(', ')} should be in view, not folded`);

    // Open the last fold by keyboard, as a person can.
    const last = thread.locator('details.chat-fold').last();
    await last.locator('summary.chat-fold-line').focus();
    await page.keyboard.press('Enter');
    await page.waitForTimeout(200);
    if (!(await last.evaluate((d) => d.open))) failures.push(`${name}: Enter didn't open the fold`);
    if (out) await page.locator('.thread-panel').screenshot({ path: `${out}/grouped-open-${name}${tag}.png` });

    // From above the end, scroll 140 px up smoothly and redraw `at` frames in. A message drawn anew
    // takes the one with the keyboard off the page, while the scroll is still near the end.
    const scrolls = await page.evaluate(async () => {
      const { render } = await import('/src/app.ts');
      const t = document.querySelector('.thread-list');
      const frame = () => new Promise((r) => requestAnimationFrame(r));
      const out = [];
      for (const [how, at] of [['redraw', 3], ['redraw of every message', 0]]) {
        t.scrollTop = t.scrollHeight - t.clientHeight - 200;
        for (let i = 0; i < 20; i++) await frame();
        const start = t.scrollTop;
        const was = [...t.children];
        let kept = 0;
        t.scrollBy({ top: -140, behavior: 'smooth' });
        const tops = [];
        for (let i = 0; i < 60; i++) {
          await frame();
          tops.push(t.scrollTop);
          if (i !== at) continue;
          // As when each line under them has changed since.
          if (at === 0) for (const el of was) el.dataset.stale = '';
          render();
          kept = was.filter((el) => el.isConnected && el.dataset.msg).length;
        }
        out.push({ how, at, start, end: t.scrollTop, tops, kept });
      }
      return out;
    });
    const open = await last.evaluate((d) => d.open);
    for (const r of scrolls) {
      console.log(`${name}: scrolled ${Math.round(r.start - r.end)}px of 140 through a ${r.how}; fold ${open ? 'open' : 'closed'}`);
      if (Math.abs(r.start - r.end - 140) > 2) failures.push(`${name}: through a ${r.how}, the scroll ended ${Math.round(r.start - r.end)}px up, not 140 (${r.tops.map(Math.round).join(' ')})`);
      if (r.at === 0 && r.kept) failures.push(`${name}: ${r.kept} messages weren't drawn anew, so this step checks nothing`);
    }
    if (!open) failures.push(`${name}: the redraw closed the fold`);
    if (!(await page.evaluate(() => document.activeElement?.closest('details.chat-fold') !== null))) failures.push(`${name}: the keyboard left the fold's line in the redraw`);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

for (const engine of [chromium, webkit])
  for (const view of ['host', 'guest'])
    for (const [w, h] of [[1024, 768], [560, 900]]) await run(engine, view, w, h);
assert.deepEqual(failures, [], failures.join('\n'));
console.log('chat grouped check passed');
