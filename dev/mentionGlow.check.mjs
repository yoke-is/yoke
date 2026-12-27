// python3 scripts/check-ui.py -- node dev/mentionGlow.check.mjs [OUT_DIR]
// A message that @-mentions the reader is tinted blue across its width, and its mention more so, in the
// channel and in a thread, light and dark, in Chromium and WebKit. Others stay on the page's own ground.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });
const ID = '01SEEDLOCAL';
const now = Date.now() - 3_600_000;
const sam = { author: { role: 'guest', id: 'm1', name: 'Sam Lee' } };
const ask = (id, min, text, more = {}) => ({ type: 'sent', id, at: now + min * 60_000, to: ID, label: 'Concierge', text, ...more });
const answer = (id, min, text) => ({ type: 'reply', id, at: now + min * 60_000, file: `${id}.md`, seq: null, is_final: true, text });
const events = [
  ask('plain', 1, 'The pricing page is up.', sam),
  ask('named', 2, '@Ana could you read the pricing page before noon? It has the new yearly plan, and I would like your eyes on the words above the table.', sam),
  answer('named', 3, '@Ana the page is ready for you. @reviewer has checked the links.'),
  answer('plain', 4, 'I have shared it with everyone.'),
  ask('all', 5, '@all lunch is at one.', sam),
  ask('mine', 6, '@all I will be a little late.'),
  ask('last', 7, 'See you there.', sam),
];

for (const engine of [chromium, webkit]) for (const theme of ['light', 'dark']) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, colorScheme: theme });
    await page.addInitScript(([id, events]) => localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events)), [ID, events]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(async (id) => { const app = await import('/src/app.ts'); app.select(id); await app.setView('chat'); }, ID);
    await page.locator('.thread [data-msg="last"]').waitFor();
    const tinted = (within) => page.locator(`${within} [data-msg]`).evaluateAll((all) => all.filter((m) => !/, 0\)$|transparent/.test(getComputedStyle(m).backgroundColor)).map((m) => m.dataset.msg));
    assert.deepEqual(await tinted('.thread'), ['named', 'all']);
    assert.equal(await page.locator('.thread [data-msg="named"]').evaluate((m) => getComputedStyle(m).borderTopWidth), '0px', 'no divider inside the tint');
    if (out) await page.screenshot({ path: `${out}/glow-${theme}-${engine.name()}.png` });
    await page.locator('.thread .thread-bar[data-thread="named"]').click();
    await page.locator('.thread-panel [data-msg="named#0"]').waitFor();
    assert.deepEqual(await tinted('.thread-panel'), ['named', 'named#0']);
    const [mine, theirs] = await page.locator('.thread-panel [data-msg="named#0"]').evaluate((m) => [m.querySelector('.mention.you'), m.querySelector('.agent-pill')].map((e) => getComputedStyle(e).backgroundColor));
    assert.notEqual(mine, theirs, "the reader's own name stands out from an agent's");
    const own = page.locator('.thread-panel [data-msg="named#0"] button.mention.you');
    const look = () => own.evaluate((e) => getComputedStyle(e).boxShadow);
    const rested = await look();
    await own.evaluate((e) => e.setAttribute('aria-pressed', 'true'));
    assert.notEqual(await look(), rested, 'the open side panel shows on the name');
    await own.evaluate((e) => e.setAttribute('aria-pressed', 'false'));
    if (out) await page.screenshot({ path: `${out}/glow-thread-${theme}-${engine.name()}.png` });
    console.log(`${engine.name()}, ${theme}: ok`);
  } finally {
    await browser.close();
  }
}
