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
        // Sets what the project has sent, draws it and looks, all in one step: a read in the
        // background fills the thread and the agents again, and redraws, at any time after. The
        // chat is told not to wait for the reader's scroll first, as in the unit tests.
        const show = (view, over) => page.evaluate(async ([view, over]) => {
          const { state, render } = await import('/src/app.ts');
          const { chat } = await import('/src/chat.ts');
          (await import('/src/scrollStill.ts')).STILL.ms = 0;
          Object.assign(state.joined[0], over);
          chat.threads.set(state.joined[0].room, []);
          state.status.delete(state.joined[0].room);
          state.view = view;
          render();
          const main = document.querySelector('main:not(.sidebar)');
          const box = (el) => { const { left, right, height } = el.getBoundingClientRect(); return { left, right, seen: height > 0 && el.checkVisibility({ visibilityProperty: true }) }; };
          const said = [...main.querySelectorAll('[role=status]')];
          return {
            main: box(main),
            waiting: said.filter((el) => el.textContent.includes('Waiting to be let in')).map((el) => ({ text: el.textContent, words: box(el.querySelector('p')) })),
            loading: said.filter((el) => el.textContent === 'Loading the chat…').map(box),
            page: document.body.textContent,
          };
        }, [view, over]);
        for (const view of ['chat', 'board', 'library']) {
          const { main, waiting, page: all } = await show(view, { admitted: false });
          assert.equal(waiting.length, 1, `${where} ${view}: said once`);
          assert.ok(!all.includes('Waiting for the owner to let you in'), `${where} ${view}: no second notice`);
          const [{ text, words }] = waiting;
          assert.ok(words.seen, `${where} ${view}: it can be seen`);
          assert.ok(words.left - main.left >= 12 && main.right - words.right >= 12, `${where} ${view}: the words keep clear of the edges`);
          assert.equal(text.includes('You can write a message now'), view === 'chat' && access === 'collaborator', `${where} ${view}: what they can do`);
          if (out) await page.screenshot({ path: `${out}/waiting-${view}-${access}-${size}-${name}${tag}.png` });
        }
        const { loading, page: all } = await show('chat', { admitted: true });
        assert.equal(loading.length, 1, `${where}: once let in, the chat says it is loading`);
        assert.ok(loading[0].seen, `${where}: that can be seen`);
        assert.ok(!all.includes('Waiting to be let in'), `${where}: the notice goes once let in`);
        await page.close();
      }
    }
    console.log(`${name}: ok`);
  } finally { await browser.close(); }
}
await Promise.all([check('chromium', chromium), check('webkit', webkit)]);
