// Headless check: a long thread's messages show before the words of its agents' records have come,
// the log says those are loading, and when they arrive nothing the person reads or opened moves,
// a smooth scroll of the chat included.
//   python3 scripts/check-ui.py --timeout 200 -- node dev/recordsLater.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const HERE = '01SEEDLOCAL';
const who = (name) => ({ name, project: HERE });
const thread = Array.from({ length: 240 }, (_, i) => {
  const at = Date.now() - (240 - i) * 60_000, n = String(i).padStart(3, '0');
  if (i % 4) return { type: 'agent_chat', id: `01REC${n}`, at, from: who('app'), to: who('AD'), activity: 'report', is_final: true, text: `Report ${i} is done.\n\nAll of its details.` };
  return i % 8 ? { type: 'reply', id: `01MSG${String(i - 4).padStart(3, '0')}`, at, file: `${i}.md`, seq: null, is_final: true, text: `Answer ${i}. ${'A few more words. '.repeat(20)}` }
    : { type: 'sent', id: `01MSG${n}`, at, to: HERE, label: 'AD', text: `Question ${i}?` };
});

for (const [name, kind] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await kind.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    page.setDefaultTimeout(60_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(([key, t]) => localStorage.setItem(key, JSON.stringify(t)), [`yoke-mock-thread-${HERE}`, thread]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&slowrecords=held`);
    await page.locator('.thread .msg').last().waitFor();
    await page.getByRole('button', { name: 'Agent-to-agent chat log', exact: true }).click();
    const line = page.locator('.agent-chat-log [data-msg="01REC239"]');
    await line.waitFor();
    assert.match(await line.innerText(), /Loading…/, `${name}: a record without its words says so`);
    assert.doesNotMatch(await line.innerText(), /reviewed/i, `${name}: and nothing about its review, which its words tell`);
    await line.locator(':scope > summary').click({ position: { x: 4, y: 4 } });
    await line.locator('.agent-chat-body').getByText('Loading…').waitFor();
    await page.screenshot({ path: `${out}/${name}-loading.png` });
    // In Chromium any new line in an open log stops a smooth scroll of the chat beside it, so there
    // the log is closed meanwhile. The app's own engine, WebKit, scrolls on beside an open one.
    if (name === 'chromium') await page.getByRole('complementary', { name: 'Agent-to-agent chat log' }).getByRole('button', { name: /^Close/ }).click();
    const messages = await page.evaluate(() => (window.__messages = [...document.querySelectorAll('.thread [data-msg]')]).length);
    // Scroll the chat smoothly from its top, and let the words come once it is moving.
    await page.waitForFunction(() => window.__sendRecords);
    const run = await page.evaluate(async (id) => {
      const { chat } = await import('/src/chat.ts');
      const box = document.querySelector('.thread');
      const first = chat.threads.get(id);
      box.scrollTop = 0;
      await new Promise((r) => setTimeout(r, 300));
      const goal = Math.min(4000, box.scrollHeight - box.clientHeight);
      box.scrollBy({ top: goal, behavior: 'smooth' });
      while (box.scrollTop < 20) await new Promise(requestAnimationFrame);
      window.__sendRecords();
      let last = 0, still = 0, back = 0, crossed = null;
      for (let i = 0; i < 600 && still < 40; i++) {
        await new Promise(requestAnimationFrame);
        if (crossed === null && chat.threads.get(id) !== first) crossed = box.scrollTop;
        if (box.scrollTop < last - 1) back++;
        still = box.scrollTop === last ? still + 1 : 0;
        last = box.scrollTop;
      }
      return { crossed, back, end: last, goal };
    }, HERE);
    console.log(name, JSON.stringify(run));
    assert.ok(run.crossed !== null && run.crossed < run.goal - 1, `${name}: the words landed while the scroll was moving`);
    assert.ok(Math.abs(run.end - run.goal) <= 2, `${name}: the scroll runs its full length`);
    assert.equal(run.back, 0, `${name}: and never jumps back`);
    assert.equal(await page.evaluate(() => window.__messages.filter((m) => m.isConnected).length), messages, `${name}: every message drawn before is still the same one`);
    if (name === 'chromium') await page.getByRole('button', { name: 'Agent-to-agent chat log', exact: true }).click();
    await line.waitFor();
    assert.match(await line.locator(':scope > summary').innerText(), /Report 239 is done\./, `${name}: the line has its words`);
    assert.match(await line.locator(':scope > summary').innerText(), /Unreviewed/);
    assert.ok(await line.evaluate((l) => l.open), `${name}: the opened line stays open`);
    await line.locator('.agent-chat-body').getByText('All of its details.').waitFor();
    assert.equal(await page.locator('.agent-chat-log [data-loading]').count(), 0);
    await page.screenshot({ path: `${out}/${name}-loaded.png` });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
console.log('ok');
