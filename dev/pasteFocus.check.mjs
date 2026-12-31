// Headless check: after Show as regular text on a pasted text, a redraw leaves keyboard focus on that
// text's button in the copy it was pressed in: the chat, an open thread or the agent log. The same
// after Show as a pill, and after leaving the text's dialog over a redraw. In Chromium and WebKit.
//   python3 scripts/check-ui.py -- node dev/pasteFocus.check.mjs
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

const ID = '01SEEDLOCAL';
const now = Date.now() - 3_600_000;
const paste = '```pasted\nRow 1\nRow 2\n```';

async function open(engine, seeded) {
  const page = await (await engine.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
  await page.addInitScript(([id, events]) => localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events)), [ID, seeded]);
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async (id) => { const app = await import('/src/app.ts'); app.select(id); await app.setView('chat'); }, ID);
  await page.locator('.thread .paste-sent').first().waitFor();
  return page;
}

/** In the copy at `place`, show the paste as text and then as a pill again, with a redraw after each. */
async function both(page, place, redraw, lost) {
  const slot = page.locator(`${place} .paste-sent`).first();
  for (const [button, press] of [
    ['.paste-fold', async () => { await slot.locator('.paste-open').press('Enter'); await page.getByRole('dialog').getByRole('button', { name: 'Show as regular text' }).press('Enter'); }],
    ['.paste-open', () => slot.locator('.paste-fold').press('Enter')],
  ]) {
    await press();
    const was = await slot.locator(button).elementHandle();
    // The tab also redraws by itself while its reads come in, so the first copy may be gone already.
    await redraw();
    await page.waitForFunction((el) => !el.isConnected, was);
    await page.waitForTimeout(60);
    if (!await slot.locator(button).evaluate((el) => document.activeElement === el)) {
      lost.push(`${place} ${button} (focus is on ${await page.evaluate(() => document.activeElement.closest('.agent-chat-log, .thread-panel, .thread')?.className ?? document.activeElement.tagName)})`);
    }
  }
}

/** A redraw under the open dialog: Escape, Close and Show as regular text act on the new copy. */
async function under(page, place, redraw, lost) {
  const slot = page.locator(`${place} .paste-sent`).first();
  const dialog = page.getByRole('dialog');
  for (const [name, press, button] of [
    ['Escape', () => page.keyboard.press('Escape'), '.paste-open'],
    ['Close', () => dialog.getByRole('button', { name: 'Close' }).press('Enter'), '.paste-open'],
    ['Show as regular text', () => dialog.getByRole('button', { name: 'Show as regular text' }).press('Enter'), '.paste-fold'],
  ]) {
    const was = await slot.locator('.paste-open').elementHandle();
    await was.press('Enter');
    await redraw();
    await page.waitForFunction((el) => !el.isConnected, was);
    await press();
    await dialog.waitFor({ state: 'detached' });
    if (!await page.evaluate(([place, button]) => document.activeElement === document.querySelector(`${place} .paste-sent ${button}`), [place, button])) lost.push(`${place} ${name} over a redraw`);
  }
  await redraw();
  await slot.locator('.paste-fold').click();
}

async function run(type) {
  const browser = await type.launch({ headless: true });
  const lost = [];
  try {
    const page = await open(browser, [{ type: 'posted', id: 'p', at: now, file: 'p.md', text: `Sort these\n\n${paste}` }]);
    // A reaction changes the message, so the redraw makes its pasted text anew.
    let n = 0;
    const react = () => page.evaluate(async ([id, on, at]) => {
      const { call } = await import('/src/app.ts');
      await call('chat_record', { id, event: { type: 'reaction', id: `r${at}`, at, target: 'posted|p', emoji: '👍', on } });
    }, [ID, n++ % 2 === 0, Date.now()]);
    await both(page, '.thread', react, lost);
    await under(page, '.thread', react, lost);
    await page.evaluate(async (id) => {
      const [app, { openThreadOf }] = await Promise.all([import('/src/app.ts'), import('/src/components/chatView.ts')]);
      openThreadOf(app.selectedProject(), 'p');
      app.render();
    }, ID);
    await page.locator('.thread-panel .paste-sent').waitFor();
    assert.equal(await page.locator('.thread .paste-sent').count(), 1, 'the pasted text is in the chat too');
    await both(page, '.thread-panel', react, lost);
    await both(page, '.thread', react, lost);
    await under(page, '.thread-panel', react, lost);

    const asked = await open(browser, [{ type: 'agent_chat', id: 'a', at: now, from: { name: 'app', project: ID }, to: { name: 'AP', project: ID }, text: `<!-- yoke:needs-answer -->\nWhich rows?\n\n${paste}`, activity: 'report' }]);
    await asked.evaluate(async (id) => {
      const [app, log] = await Promise.all([import('/src/app.ts'), import('/src/components/agentChatLogPanel.ts')]);
      log.openAgentChatLog(id);
      app.render();
    }, ID);
    await asked.locator('.agent-chat-log .paste-sent').waitFor();
    assert.equal(await asked.locator('.thread .paste-sent').count(), 1, 'the question is in the chat too');
    await both(asked, '.agent-chat-log', () => asked.evaluate(async () => (await import('/src/app.ts')).render()), lost);
    assert.deepEqual(lost, [], `${type.name()}: buttons that lose focus on a redraw`);
  } finally {
    await browser.close();
  }
}

// One after the other in each browser, the two browsers side by side.
const ran = await Promise.allSettled([run(chromium), run(webkit)]);
for (const r of ran) if (r.status === 'rejected') console.error(r.reason);
assert.ok(ran.every((r) => r.status === 'fulfilled'), 'see above');
console.log('ok: a redraw leaves focus on a pasted text\'s button, in the chat, a thread and the agent log');
