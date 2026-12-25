// Headless check that the Inbox says what its count is made of, with a long list like a real one:
// the sidebar's number is the sum of the parts, each part is its section's count and rows, and
// pressing one brings that section into view, opening it when it was closed.
//   python3 scripts/check-ui.py -- node dev/inboxSum.check.mjs OUT_DIR
// ENGINE=webkit runs it in WebKit, which the Mac app uses.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
const browser = await (process.env.ENGINE === 'webkit' ? webkit : chromium).launch({ headless: true });
const project = '01SEEDREMOTEREPO';
try {
  for (const width of [1280, 760]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, deviceScaleFactor: 2 });
    page.setDefaultTimeout(15_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript((project) => {
      const items = Array.from({ length: 93 }, (_, i) => ({ id: `h${i}`, project: '01SEEDLOCAL', source: `reply-${i}`, need: { title: `Sign in to service ${i + 1}`, steps: ['Open its Accounts page.'] }, done: false, active: true }));
      localStorage.setItem('yoke-mock-hands', JSON.stringify({ items }));
      const at = Date.now() - 600_000;
      localStorage.setItem(`yoke-mock-thread-${project}`, JSON.stringify(Array.from({ length: 4 }, (_, i) => [
        { type: 'sent', id: `s${i}`, at: at + i * 1000, text: `Question ${i}`, to: project, label: 'AD' },
        { type: 'reply', id: `s${i}`, at: at + i * 1000 + 500, file: `f${i}`, seq: 1, is_final: true, text: `Answer ${i}.` },
      ]).flat()));
      localStorage.setItem('yoke.inbox.read', JSON.stringify({ host: { [project]: { k: '', n: 0 } } }));
    }, project);
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&needs=20`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
    const line = page.locator('main.inbox .inbox-sum');
    // Each part loads on its own, the tasks last: measured before all four are in, the list is short.
    for (const part of ['Only you can do 93', 'Tasks that need you 21', 'Projects that need you 2', 'New in your threads 4']) {
      await line.getByRole('button', { name: part }).waitFor();
    }

    const seen = await page.evaluate(() => ({
      badge: document.querySelector('.inbox-badge').textContent,
      says: document.querySelector('.inbox-sum > span').textContent,
      parts: [...document.querySelectorAll('.inbox-sum-part')].map((b) => b.textContent),
      sections: [...document.querySelectorAll('main.inbox .inbox-section')].map((s) => ({
        name: s.getAttribute('aria-label'),
        count: Number(s.querySelector('.inbox-count')?.textContent ?? 0),
        rows: s.querySelectorAll('.inbox-item, .inbox-request, .merge-ask, .hands-list > li').length,
        below: s.getBoundingClientRect().top > innerHeight,
      })),
      left: ['.inbox-sum', '.inbox-filter'].map((c) => Math.round(document.querySelector(`main.inbox ${c}`).getBoundingClientRect().left)),
      wider: document.querySelector('main.inbox').scrollWidth - document.querySelector('main.inbox').clientWidth,
    }));
    console.log(width, JSON.stringify(seen));
    assert.equal(seen.says, `${seen.badge} waiting:`);
    assert.equal(seen.sections.reduce((n, s) => n + s.count, 0), Number(seen.badge), 'the sections add up to the badge');
    assert.deepEqual(seen.parts, seen.sections.map((s) => `${s.name} ${s.count}`));
    for (const s of seen.sections) assert.equal(s.rows, s.count, `${s.name} lists what it counts`);
    assert.ok(seen.sections.at(-1).below, 'the last section starts below the screen, so only the line names it');
    assert.equal(seen.left[0], seen.left[1], 'the line starts where the filter does');
    assert.ok(seen.wider <= 0, 'the line wraps, with no sideways scroll');
    await page.screenshot({ path: `${out}/inbox-sum-${width}.png` });

    for (const name of ['New in your threads', 'Only you can do']) {
      await line.getByRole('button', { name }).click();
      const where = await page.evaluate((name) => {
        const h = document.querySelector(`main.inbox section[aria-label="${name}"] h2`);
        const r = h.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + 30, r.top + r.height / 2);
        return { shown: r.top >= 0 && r.bottom <= innerHeight && h.contains(hit), collapsed: h.parentElement.classList.contains('collapsed') };
      }, name);
      assert.deepEqual(where, { shown: true, collapsed: false }, name);
      await page.screenshot({ path: `${out}/inbox-sum-${width}-${name.split(' ')[0].toLowerCase()}.png` });
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('PASS the Inbox says what its count is made of');
} finally {
  await browser.close();
}
