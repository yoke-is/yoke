// python3 scripts/check-ui.py -- node dev/threadPush.check.mjs
// A reply shows within 0.1 s of being saved, in Chromium and WebKit, a background redraw just before
// it included; and with the word of it dropped (?nopush), the 4-second poll of a thread with an open
// question still shows it.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';
import { openReplies } from './threadFixture.mjs';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const HERE = '01SEEDLOCAL';
const events = Array.from({ length: 20 }, (_, i) => [
  { type: 'sent', id: `q${i}`, at: 1_000 + i * 10, to: HERE, label: 'Concierge', text: `Question ${i}` },
  { type: 'reply', id: `q${i}`, at: 1_001 + i * 10, file: `q${i}.md`, seq: null, is_final: true, text: `Answer ${i}.` },
]).flat();

/** In the page: save a line, and the time until it is put in the thread, in ms. That happens at the
 *  start of a frame (scrollStill.ts), which then shows it. */
const save = async ({ here, id, busy, answers }) => {
  const { call, render } = await import('/src/app.ts');
  if (busy) render();
  const shown = () => document.querySelector(answers ? '.thread-panel' : '.thread')?.textContent.includes(`Reply ${id}.`);
  let at = null;
  const seen = new MutationObserver(() => { if (at === null && shown()) at = performance.now(); });
  seen.observe(document.body, { childList: true, subtree: true, characterData: true });
  const began = performance.now();
  await call('chat_record', { id: here, event: answers
    ? { type: 'reply', id, at: Date.now(), file: `${id}.md`, seq: null, is_final: true, text: `Reply ${id}.` }
    : { type: 'posted', id, at: Date.now(), file: `${id}.md`, text: `Reply ${id}.` } });
  while (at === null && performance.now() - began < 8_000) await new Promise((r) => setTimeout(r, 20));
  seen.disconnect();
  return at === null ? null : at - began;
};

async function open(browser, flags) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  await page.addInitScript(({ id, events }) => localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events)), { id: HERE, events: flags ? [...events, { type: 'sent', id: 'open', at: Date.now(), to: HERE, label: 'Concierge', text: 'An open question' }] : events });
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent&calm${flags}`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('.thread [data-msg^="q19"]').first().waitFor();
  await page.waitForTimeout(1500);
  return page;
}

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await open(browser, '');
    for (const busy of [false, true]) {
      const took = [];
      for (let n = 0; n < 9; n++) {
        took.push(await page.evaluate(save, { here: HERE, id: `new${busy ? 'b' : 'a'}${n}`, busy }));
        await page.waitForTimeout(400);
      }
      assert.ok(took.every((t) => t !== null), `${engine.name()}: every line shows`);
      const middle = [...took].sort((a, b) => a - b)[4];
      console.log(`${engine.name()}${busy ? ' just after a redraw' : ''}: ${took.map((t) => Math.round(t)).join(', ')} ms`);
      assert.ok(middle < 100, `${engine.name()}: shown ${Math.round(middle)} ms after it was saved`);
    }
    await page.close();
    const without = await open(browser, '&nopush');
    // An answer shows in its message's thread, not in the channel.
    await openReplies(without, 'An open question');
    const late = await without.evaluate(save, { here: HERE, id: 'open', busy: false, answers: true });
    assert.ok(late !== null, `${engine.name()}: the poll brings it`);
    console.log(`${engine.name()} with no word of it: ${Math.round(late)} ms`);
    assert.ok(late < 6_000, `${engine.name()}: the 4-second poll brings it, not a slower one`);
  } finally {
    await browser.close();
  }
}
