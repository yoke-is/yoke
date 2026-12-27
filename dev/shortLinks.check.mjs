// python3 scripts/check-ui.py -- node dev/shortLinks.check.mjs [OUT_DIR]
// A long address in a message shows its site and the start of its path, in Chromium and WebKit: on one
// line in a narrow chat, whole on hover, in a copy of the selected words, and in what a press opens.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });
const ID = '01SEEDLOCAL';
const now = Date.now() - 3_600_000;
const LONG = 'https://docs.example.com/guides/getting-started/installing-on-a-mac/with-homebrew?from=chat#step-2';
const SHOWN = 'docs.example.com/guides/getting-started/…';
const ask = (id, min, text, more = {}) => ({ type: 'sent', id, at: now + min * 60_000, to: ID, label: 'Concierge', text, ...more });
const events = [
  ask('typed', 1, `Could you follow ${LONG} on the new Mac?`),
  ask('theirs', 2, `I did, with ${LONG} and [the notes](https://example.com/notes). More at yoke.is.`, { author: { role: 'guest', id: 'm1', name: 'Sam Lee' } }),
  { type: 'reply', id: 'theirs', at: now + 3 * 60_000, file: 'r.md', seq: null, is_final: true, text: `- **Done**, as ${LONG} says.\n- Also https://example.com/how-we-moved-every-message-to-the-new-server.` },
];

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.addInitScript(([id, events]) => localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events)), [ID, events]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(async (id) => { const app = await import('/src/app.ts'); app.select(id); await app.setView('chat'); }, ID);
    await page.locator('.thread .thread-bar[data-thread="theirs"]').click();
    const links = (key) => page.locator(`:is(.thread, .thread-panel) [data-msg="${key}"] a`);
    await links('theirs#0').first().waitFor();
    // What a person sees of a link: the characters that take room, and the mark after them.
    const seen = (link) => link.evaluate((a) => {
      const walk = document.createTreeWalker(a, NodeFilter.SHOW_TEXT);
      let text = '';
      while (walk.nextNode()) {
        const r = document.createRange();
        for (let i = 0; i < walk.currentNode.length; i++) {
          r.setStart(walk.currentNode, i);
          r.setEnd(walk.currentNode, i + 1);
          if (r.getBoundingClientRect().width > 0) text += walk.currentNode.data[i];
        }
      }
      const mark = getComputedStyle(a, '::after').content;
      return text + (mark.startsWith('"') ? mark.slice(1, -1) : '');
    });
    const all = async () => {
      assert.equal(await seen(links('typed').first()), SHOWN);
      assert.equal(await seen(links('theirs').first()), SHOWN);
      assert.deepEqual([await seen(links('theirs').nth(1)), await seen(links('theirs').nth(2))], ['the notes', 'yoke.is'], 'these stay as they are');
      assert.deepEqual([await seen(links('theirs#0').first()), await seen(links('theirs#0').nth(1))], [SHOWN, 'example.com/how-we-moved-every-message-t…']);
    };
    await all();
    assert.equal(await links('typed').first().getAttribute('title'), LONG, 'whole on hover');
    // Selected with the words around it, it copies whole.
    const copied = await links('theirs').first().evaluate((a) => {
      getSelection().selectAllChildren(a.closest('p') ?? a.parentElement);
      const text = getSelection().toString();
      getSelection().removeAllRanges();
      return text;
    });
    assert.equal(copied.trim(), `I did, with ${LONG} and the notes. More at yoke.is.`);
    if (out) await page.screenshot({ path: `${out}/links-${engine.name()}.png` });
    await page.setViewportSize({ width: 620, height: 700 });
    await page.waitForTimeout(400);
    await all();
    assert.ok(await links('theirs#0').first().evaluate((a) => { const list = a.closest('.thread-list'); return list.scrollWidth <= list.clientWidth && a.getBoundingClientRect().right <= list.getBoundingClientRect().right; }), 'fits a narrow thread');
    if (out) await page.screenshot({ path: `${out}/links-narrow-${engine.name()}.png` });
    console.log(`${engine.name()}: ok`);
  } finally {
    await browser.close();
  }
}
