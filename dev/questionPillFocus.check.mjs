// Headless check: a redraw leaves keyboard focus on the task pill that had it in an agent's question
// that waits for you, in the chat and in the agent log, which can both show the question. A pill in an
// opened line of the log keeps it too. So does a pull request's pill written as a number, which is
// drawn before Yoke has looked the number up. In Chromium and WebKit.
//   python3 scripts/check-ui.py -- node dev/questionPillFocus.check.mjs
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

const ID = '01SEEDLOCAL';
const REFS = ['PR #12', 'yoke-site#13', '#1234'];
const now = Date.now() - 3_600_000;
const line = (id, text) => ({ type: 'agent_chat', id, at: now, from: { name: 'app', project: ID }, to: { name: 'AP', project: ID }, text, activity: 'report' });

async function run(type) {
  const browser = await type.launch({ headless: true });
  try {
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(async (id) => { const app = await import('/src/app.ts'); app.select(id); await app.setView('chat'); }, ID);
    await page.evaluate(async () => { window.__chat = (await import('/src/chat.ts')).chat; });
    const bead = await (await page.waitForFunction((id) => [...window.__chat.beadIds.get(id) ?? []][0], ID)).jsonValue();
    const text = `Should ${bead} go first, or should ${bead} wait?`;
    await page.evaluate(async ([id, events]) => {
      const { call } = await import('/src/app.ts');
      for (const event of events) await call('chat_record', { id, event });
    }, [ID, [line('ask', `<!-- yoke:needs-answer -->\n${text}`), line('said', text),
      ...REFS.flatMap((ref, i) => [line(`ask${i}`, `<!-- yoke:needs-answer -->\nShould ${ref} go first?`), line(`said${i}`, `Should ${ref} go first?`)])]]);
    const lost = [];
    const each = async (place, pills = `${place} [data-bead-id="${bead}"] .pill-open`, order = [0, 1]) => {
      await page.locator(pills).nth(order.length - 1).waitFor();
      for (const i of order) {
        const was = await page.evaluateHandle(([sel, i]) => { const el = document.querySelectorAll(sel)[i]; el.focus(); return el; }, [pills, i]);
        await page.evaluate(async () => (await import('/src/app.ts')).render());
        await page.waitForFunction((el) => !el.isConnected, was);
        // Found and compared in one step, since another redraw can come between two.
        if (!await page.evaluate(([sel, i]) => document.activeElement === document.querySelectorAll(sel)[i], [pills, i])) lost.push(`${place}, pill ${i + 1}: focus is on ${await page.evaluate(() => document.activeElement.tagName)}`);
      }
    };
    // Once its state is read, the pill keeps focus from the first redraw on.
    const pr = (place) => each(place, `${place} .pr-pill[data-state]`, [0]);
    const thread = '.thread [data-msg="ask"]';
    await each(thread);
    for (const i of REFS.keys()) await pr(`.thread [data-msg="ask${i}"]`);
    await page.evaluate(async (id) => {
      const [app, log] = await Promise.all([import('/src/app.ts'), import('/src/components/agentChatLogPanel.ts')]);
      log.openAgentChatLog(id);
      app.render();
    }, ID);
    await each(thread);
    await each('.agent-chat-log [data-msg="ask"]');
    await page.locator('.agent-chat-log details[data-msg="said"]').evaluate((el) => { el.open = true; });
    await each('.agent-chat-log [data-msg="said"] .agent-chat-body');
    for (const i of REFS.keys()) {
      await page.locator(`.agent-chat-log details[data-msg="said${i}"]`).evaluate((el) => { el.open = true; });
      await pr(`.agent-chat-log [data-msg="said${i}"] .agent-chat-body`);
    }
    assert.deepEqual(lost, [], `${type.name()}: pills that lose focus on a redraw`);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

await Promise.all([run(chromium), run(webkit)]);
console.log('ok: a redraw leaves focus on the pill of a task or pull request in a waiting question, in the chat and the agent log, and in an opened log line');
