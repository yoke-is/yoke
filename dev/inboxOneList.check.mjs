// Headless check: the Inbox is one list. Every row leads with a chat, epic or task icon, a blocked
// task waits under Tasks that need you (there is no separate Tasks section), and a section with
// nothing in it isn't drawn. The empty Inbox's one line is tested in src/components/inboxView.test.ts.
//   python3 scripts/check-ui.py -- node dev/inboxOneList.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const width of [1280, 760]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?asks&merge=49&signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor();
    await page.evaluate(async () => {
      const app = await import('/src/app.ts');
      const project = app.state.projects[0].id;
      // Held in Blocked, so the Inbox's sweep of the tasks keeps its news.
      await app.call('bead_write', { id: project, bead: 'yoke-m1', write: { kind: 'status', status: 'blocked' } });
      localStorage.setItem('yoke.inbox.tasks', JSON.stringify([
        { project, id: 'yoke-m1', title: 'Land the voice composer', to: 'blocked', why: 'accountable', at: Date.now() },
        // Done news needs nothing from the host: the Inbox leaves it out.
        { project, id: 'yoke-7k2.1', title: 'A task that finished', to: 'done', why: 'informed', at: Date.now() },
      ]));
      app.setMode({ kind: 'inbox' });
    });
    await page.locator("section[aria-label='Tasks that need you'] .inbox-item").filter({ hasText: 'Land the voice composer' }).waitFor();
    await page.locator("section[aria-label='Needs your answer'] .inbox-item").first().waitFor();

    const shape = await page.evaluate(() => [...document.querySelectorAll('main.inbox section.inbox-section')].map((s) => ({
      label: s.getAttribute('aria-label'),
      rows: s.querySelectorAll('.inbox-item, .inbox-request, .hands-list > li, .hands-live').length,
      kinds: [...s.querySelectorAll('.inbox-item, .inbox-request')].map((r) => r.querySelector('.inbox-kind')?.getAttribute('aria-label') ?? null),
    })));
    assert.ok(shape.length > 0, 'no sections');
    assert.ok(!shape.some((s) => s.label === 'Tasks'), 'a separate Tasks section is drawn');
    for (const s of shape) {
      assert.ok(s.rows > 0, `${s.label} is drawn with nothing in it`);
      for (const k of s.kinds) assert.ok(['Chat', 'Epic', 'Task'].includes(k), `${s.label} has a row without a kind icon`);
    }
    assert.ok(shape.find((s) => s.label === 'Needs your answer').kinds.every((k) => k === 'Chat'));
    assert.ok(shape.find((s) => s.label === 'Tasks that need you').kinds.every((k) => k === 'Task'));
    const text = await page.locator('main.inbox').innerText();
    assert.ok(!text.includes('A task that finished'), 'done task news is listed');
    console.log(width, JSON.stringify(shape.map((s) => [s.label, s.rows])));
    await page.locator('main.inbox').screenshot({ path: `${out}/inbox-one-list-${width}.png` });

    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('ok', { out });
} finally {
  await browser.close();
}
