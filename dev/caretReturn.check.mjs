// python3 scripts/check-ui.py --timeout 240 -- node dev/caretReturn.check.mjs [OUT_DIR]
// Leaving Yoke for another app and coming back keeps the caret where it was, in a thread's reply box
// and in the channel's, so typing goes on from there: with words typed plainly, with the caret
// partway, and with a letter an input method is still composing (an accent, say). It runs in this
// Mac's own WebKit (dev/webkitHost.swift; macOS only), as Playwright's can't leave its window.
// SHOT_TAG=before takes the pictures without judging.
import assert from 'node:assert/strict';
import { host } from './webkitHost.mjs';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
assert.equal(process.platform, 'darwin', 'This check needs macOS: it runs in the WebKit the Mac app uses.');
const out = process.argv[2];
const tag = process.env.SHOT_TAG ?? 'after';
const ID = '01SEEDLOCAL';
const thread = [{ type: 'sent', id: 'a', at: Date.now() - 3_600_000, to: ID, label: 'Concierge', text: 'Where should we meet on Friday?' }];
const page = host(`localStorage.setItem('yoke-mock-thread-${ID}', ${JSON.stringify(JSON.stringify(thread))});`, 'silent=1&update=none')();

const until = async (js, what) => {
  for (let i = 0; i < 300; i++) {
    if (await page.js(js)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Waited 30 s for ${what}`);
};
const box = "document.querySelector('.composer-wrap .vc-text')";
const now = async () => JSON.parse(await page.js(`(() => { const b = ${box}; return JSON.stringify({ words: b.value, caret: [b.selectionStart, b.selectionEnd] }); })()`));
const start = async (words) => {
  await page.front(true);
  await page.js(`${box}.value = ''; ${box}.focus(); 1`);
  await page.keys(words);
};
const leaveAndReturn = async () => { await page.front(false); await page.front(true); };
const wrong = [];
const same = (got, want, what) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? 'ok' : 'WRONG'}: ${what}: ${JSON.stringify(got)}${ok ? '' : `, not ${JSON.stringify(want)}`}`);
  if (!ok) wrong.push(what);
};

try {
  await until("!!document.querySelector('html[data-mock-ready]') && !!document.querySelector('.composer-wrap .vc-text')", 'the chat');
  for (const place of ['channel', 'thread']) {
    if (place === 'thread') {
      await page.js(`void (async () => {
        const app = await import('/src/app.ts');
        (await import('/src/components/chatView.ts')).openThreadOf(app.selectedProject(), 'a');
        app.render();
      })(); 1`);
      await until("!!document.querySelector('.thread-panel .composer-wrap .vc-text')", "the thread's reply box");
    }
    await start('See you at 5');
    await leaveAndReturn();
    await page.keys('pm');
    same(await now(), { words: 'See you at 5pm', caret: [14, 14] }, `${place}, typed plainly`);

    await start('See you at 5');
    await page.js(`${box}.setSelectionRange(3, 3); 1`);
    await leaveAndReturn();
    same(await now(), { words: 'See you at 5', caret: [3, 3] }, `${place}, caret partway`);

    await start('Meet at the caf');
    await page.compose('é');
    await leaveAndReturn();
    same((await now()).caret, [16, 16], `${place}, back with an accent being composed`);
    await page.commit();
    await page.keys(' at 5');
    same(await now(), { words: 'Meet at the café at 5', caret: [21, 21] }, `${place}, then typed on`);
    if (out) console.log(await page.shot(`${out}/caret-return-${place}-${tag}.png`));
  }
} finally {
  page.close();
}
if (tag !== 'before') assert.deepEqual(wrong, [], 'the caret moved');
