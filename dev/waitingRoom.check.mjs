// Someone who joined a project but isn't let in yet is told so in the chat, the Board and the
// Library, never shown an empty project; once let in, the chat says it is loading.
//   python3 scripts/check-ui.py -- node dev/waitingRoom.check.mjs [OUT_DIR]
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2];
if (out) await mkdir(out, { recursive: true });
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';

async function check(name, engine) {
  const browser = await engine.launch({ headless: true });
  try {
    for (const [size, viewport] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]]) {
      for (const access of ['viewer', 'collaborator']) {
        const where = `${name} ${size} ${access}`;
        const page = await browser.newPage({ viewport });
        await page.goto(`${process.env.YOKE_MOCK_URL}?mode=guest&access=${access}`);
        await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
        await page.locator('main.chat').waitFor();
        // Nothing of the project has arrived: its reads stay unanswered, so no poll fills it in.
        await page.evaluate(() => {
          const bridge = window.__TAURI_INTERNALS__;
          const answer = bridge.invoke;
          const held = new Set(['chat_history', 'chat_poll', 'chat_outbox', 'kitchen_status', 'guest_view']);
          bridge.invoke = (cmd, ...rest) => held.has(cmd) ? new Promise(() => {}) : answer(cmd, ...rest);
        });
        await page.waitForTimeout(300); // reads already asked for are answered first
        const show = (view, over) => page.evaluate(async ([view, over]) => {
          const { state, render } = await import('/src/app.ts');
          const { chat } = await import('/src/chat.ts');
          Object.assign(state.joined, over);
          chat.threads.set(state.joined.room, []);
          state.status.delete(state.joined.room);
          state.view = view;
          render();
        }, [view, over]);
        const main = page.locator('main:not(.sidebar)').first();
        for (const view of ['chat', 'board', 'library']) {
          await show(view, { admitted: false });
          const note = main.getByRole('status').filter({ hasText: 'Waiting to be let in' });
          await note.waitFor({ timeout: 10_000 });
          assert.equal(await note.count(), 1, `${where} ${view}: said once`);
          assert.equal(await page.getByText('Waiting for the host to let you in').count(), 0, `${where} ${view}: no second notice`);
          const [text, around] = await Promise.all([note.locator('p').boundingBox(), main.boundingBox()]);
          assert.ok(text.x - around.x >= 12 && around.x + around.width - (text.x + text.width) >= 12, `${where} ${view}: the words keep clear of the edges`);
          assert.equal(await note.getByText('You can write a message now').count(), view === 'chat' && access === 'collaborator' ? 1 : 0, `${where} ${view}: what they can do`);
          if (out) await page.screenshot({ path: `${out}/waiting-${view}-${access}-${size}-${name}${tag}.png` });
        }
        await show('chat', { admitted: true });
        await main.getByText('Loading the chat…', { exact: true }).waitFor({ timeout: 10_000 });
        assert.equal(await page.getByText('Waiting to be let in').count(), 0, `${where}: the notice goes once let in`);
        await page.close();
      }
    }
    console.log(`${name}: ok`);
  } finally { await browser.close(); }
}
await Promise.all([check('chromium', chromium), check('webkit', webkit)]);
