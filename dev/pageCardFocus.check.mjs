// Headless check: a redraw leaves keyboard focus on the page card's button that had it, in the same
// copy of the card: a message's card is in the chat and in its open thread, an agent's question is in
// the chat and in the agent log, and in the Ship tab the note and the Concierge's reply can show the
// same page. In Chromium and WebKit.
//   python3 scripts/check-ui.py -- node dev/pageCardFocus.check.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

const ID = '01SEEDLOCAL';
const BUTTONS = ['Load live page', 'Snapshot', 'Reload', 'Expand', 'Open externally', 'Deploy preview'];
// The Ship tab shows the answer to this message as the Concierge's reply.
const REQUEST = JSON.parse(/const REQUEST = (".*");/.exec(readFileSync('src/components/deployView.ts', 'utf8'))[1]);
const card = '```preview\n' + JSON.stringify({ id: 'landing', url: 'http://localhost:3000/', title: 'Landing page' }) + '\n```';
const now = Date.now() - 3_600_000;
const events = [{ type: 'posted', id: 'p', at: now, file: 'p.md', text: card }];

async function open(engine, seeded) {
  const page = await (await engine.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
  await page.addInitScript(([id, events]) => localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events)), [ID, seeded]);
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  return page;
}

/** Focus each button of the card at `place`, change what is drawn with `redraw`, and see where focus is. */
async function each(page, place, redraw) {
  const buttons = () => page.locator(`${place} .page-preview .page-tools button`);
  await buttons().first().waitFor();
  assert.deepEqual(await buttons().allTextContents(), BUTTONS, `${place}: the card's buttons`);
  const lost = [];
  for (const [i, name] of BUTTONS.entries()) {
    // Found and focused in one step: the tab also redraws by itself while its reads come in.
    const was = await page.evaluateHandle(([sel, i]) => { const el = document.querySelectorAll(sel)[i]; el.focus(); return el; }, [`${place} .page-preview .page-tools button`, i]);
    await redraw(i);
    await page.waitForFunction((el) => !el.isConnected, was);
    await page.waitForTimeout(60);
    if (!await buttons().nth(i).evaluate((el) => document.activeElement === el)) {
      lost.push(`${name} (focus is on ${await page.evaluate(() => document.activeElement.closest('.agent-chat-log, .thread-panel, .deploy-reply, .deploy-note, .thread')?.className ?? document.activeElement.tagName)})`);
    }
  }
  return lost.map((l) => `${place}: ${l}`);
}

async function run(type) {
  const browser = await type.launch({ headless: true });
  try {
    const page = await open(browser, events);
    await page.evaluate(async (id) => { const app = await import('/src/app.ts'); app.select(id); await app.setView('chat'); }, ID);
    // A reaction changes the message, so the redraw makes its card anew.
    let n = 0;
    const react = () => page.evaluate(async ([id, on, at]) => {
      const { call } = await import('/src/app.ts');
      await call('chat_record', { id, event: { type: 'reaction', id: `r${at}`, at, target: 'posted|p', emoji: '👍', on } });
    }, [ID, n++ % 2 === 0, Date.now()]);
    const lost = await each(page, '.thread', react);
    await page.evaluate(async (id) => {
      const [app, { openThreadOf }] = await Promise.all([import('/src/app.ts'), import('/src/components/chatView.ts')]);
      openThreadOf(app.selectedProject(), 'p');
      app.render();
    }, ID);
    await page.locator('.thread-panel .page-preview').waitFor();
    assert.equal(await page.locator('.thread .page-preview').count(), 1, 'the card is in the chat too');
    lost.push(...await each(page, '.thread', react), ...await each(page, '.thread-panel', react));

    const asked = await open(browser, [{ type: 'agent_chat', id: 'a', at: now, from: { name: 'app', project: ID }, to: { name: 'AP', project: ID }, text: `<!-- yoke:needs-answer -->\nWhich page?\n\n${card}`, activity: 'report' }]);
    await asked.evaluate(async (id) => {
      const [app, log] = await Promise.all([import('/src/app.ts'), import('/src/components/agentChatLogPanel.ts')]);
      app.select(id);
      await app.setView('chat');
      log.openAgentChatLog(id);
      app.render();
    }, ID);
    await asked.locator('.thread .page-preview').waitFor(); // the question is in the chat too
    lost.push(...await each(asked, '.agent-chat-log', () => asked.evaluate(async () => (await import('/src/app.ts')).render())));

    const ship = await open(browser, [
      { type: 'sent', id: 'd', at: now, to: ID, label: 'Concierge', text: REQUEST },
      { type: 'reply', id: 'd', at: now + 1, file: 'd.md', seq: null, is_final: true, text: card },
    ]);
    await ship.evaluate(async ([id, text]) => {
      const app = await import('/src/app.ts');
      await app.call('deploy_note_save', { id, text });
      app.select(id);
      localStorage.setItem('yoke.ship', 'deploys');
      await app.setView('deploy');
    }, [ID, card]);
    const render = () => ship.evaluate(async () => (await import('/src/app.ts')).render());
    await ship.locator('.deploy-reply .page-preview').waitFor();
    lost.push(...await each(ship, '.deploy-note:not(.deploy-reply)', render), ...await each(ship, '.deploy-reply', render));
    assert.deepEqual(lost, [], `${type.name()}: buttons that lose focus on a redraw`);
  } finally {
    await browser.close();
  }
}

await run(chromium);
await run(webkit);
console.log(`ok: a redraw leaves focus on each of the page card's ${BUTTONS.length} buttons, in the chat, a thread, the agent log, the note and the Concierge's reply`);
