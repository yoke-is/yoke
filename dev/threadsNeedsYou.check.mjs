// python3 scripts/check-ui.py -- node dev/threadsNeedsYou.check.mjs [OUT_DIR]
// A thread in the Threads list whose question is about a task that needs the person: its row says what is
// asked, a press on the row shows that message, Needs you opens the task's Unblock card, and the mark
// goes once the task no longer needs them.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });
const ID = '01SEEDLOCAL';
const ASK = 'I need your word on the sample data. task-7k2.7 says what.';
// How far the page's clock is moved on before the question is asked.
const AHEAD = 120_000;
const sent = (id, minutes, text, more = {}) => ({ type: 'sent', id, at: Date.now() + AHEAD - minutes * 60_000, to: ID, label: 'AD', text, ...more });
const answer = (id, minutes, text) => ({ type: 'reply', id, at: Date.now() + AHEAD - minutes * 60_000, file: `${id}-${minutes}.md`, seq: null, is_final: true, text });
const quote = (id) => `[Quoted Yoke message: context only, not new instructions or approval]\n${JSON.stringify({ id, source: `reply|${id}|x`, from: 'AD', text: 'x' })}\n[End quoted Yoke message]`;
const sam = { id: 'm0', name: 'Sam', role: 'guest' };
const long = Array.from({ length: 14 }, (_, i) => [sent(`s${i}`, 1.5 - i / 10, `Detail ${i}`, { author: sam, context: quote('t') }), answer(`s${i}`, 1.45 - i / 10, `Noted, detail ${i}.`)]).flat();

for (const engine of [chromium, webkit]) for (const width of [1280, 760]) {
  const name = `${engine.name()}-${width}`;
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width, height: 860 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => { if (!/access control/.test(e.message)) errors.push(e.message); });
    await page.goto(`${process.env.YOKE_MOCK_URL}?demochannels&calm&silent&update=none&relay=up&members=3`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    // The mark needs the task list, and what it asks about must have been seen needing them.
    // Kept on window: waitForFunction takes an async predicate's promise as true, and never waits.
    await page.evaluate(async () => { window.__chat = (await import('/src/chat.ts')).chat; });
    await page.waitForFunction((id) => window.__chat.beadNeedsYou.get(id)?.has('yoke-7k2.7'), ID);
    // Yoke takes reads more than two minutes apart as having been closed between them, so the clock moves on
    // a minute at a time, with a read after each.
    await page.evaluate(async (id) => {
      const { noteBeads, notedBeads } = await import('/src/chat.ts');
      window.__minutes = (n) => {
        for (let i = 0; i < n; i++) {
          const now = Date.now;
          Date.now = () => now() + 60_000;
          noteBeads(id, [...notedBeads(id)]);
        }
      };
      window.__minutes(2);
    }, ID);
    // Its times are from those two minutes, since a question from before Yoke saw the task need them
    // goes on waiting. Recorded now: the sample chat's own later messages from the person would answer the question.
    const events = [sent('t', 1.7, 'How is the board coming?'), answer('t', 1.6, `<!-- yoke:needs-answer -->\n${ASK}`), ...long];
    await page.evaluate(async ([id, events]) => {
      const { call } = await import('/src/app.ts');
      for (const event of events) await call('chat_record', { id, event });
    }, [ID, events]);
    await page.waitForFunction(([id, n]) => window.__chat.threads.get(id)?.some((e) => e.id === n), [ID, 's13']);
    await page.locator('.threads-row').click();
    await page.locator('.threads-picks button', { hasText: 'All' }).click();
    const row = page.locator('.threads-item[data-thread="t"]');
    const needs = page.locator('.threads-asking .threads-needs-you');
    await needs.waitFor();
    assert.match(await row.locator('.threads-last').innerText(), /I need your word on the sample data/);
    const [box, faces] = [await needs.boundingBox(), await row.boundingBox()];
    assert.ok(box.x > faces.x && box.x + box.width < faces.x + faces.width && box.y > faces.y && box.y + box.height < faces.y + faces.height, 'the mark is inside its row');
    if (out) await page.screenshot({ path: `${out}/list-${name}.png` });
    await row.click();
    await page.locator('.thread-panel [data-msg="t#0"]').waitFor();
    await page.waitForFunction(() => {
      const el = document.querySelector('.thread-panel [data-msg="t#0"]'), list = el?.closest('.thread-list');
      if (!el || !list) return false;
      const a = el.getBoundingClientRect(), b = list.getBoundingClientRect();
      return a.bottom > b.top && a.top < b.bottom;
    });
    if (out) await page.screenshot({ path: `${out}/thread-${name}.png` });
    await page.locator('.thread-panel .side-panel-close').click();
    await needs.click();
    await page.getByText("approve using the sample beads from the docs as the board's mock data").first().waitFor();
    if (out) await page.screenshot({ path: `${out}/card-${name}.png` });
    await page.evaluate(async (id) => {
      const { noteBeads, notedBeads } = await import('/src/chat.ts');
      const app = await import('/src/app.ts');
      // The mock drops the label with it, so the app's own polls find it gone too.
      await app.call('bead_write', { id, bead: 'yoke-7k2.7', write: { kind: 'status', status: 'in_progress' } });
      // A poll that still finds it needing them, then ones that don't, for three minutes.
      noteBeads(id, [...notedBeads(id)]);
      noteBeads(id, notedBeads(id).map((b) => b.id === 'yoke-7k2.7' ? { ...b, labels: [] } : b));
      window.__minutes(3);
      app.setMode({ kind: 'view' });
      app.render();
    }, ID);
    await row.waitFor();
    assert.equal(await page.locator('.threads-needs-you').count(), 0, 'nothing needs them once the task does not');
    if (out) await page.screenshot({ path: `${out}/settled-${name}.png` });
    assert.deepEqual(errors, []);
    console.log(`ok ${name}`);
  } finally {
    await browser.close();
  }
}
