// Headless check, in Chromium and WebKit, that Add agents' Plow chats keep a press their list
// redraws during: Other chats with an add's answer landing while the button is down and on the
// click, and Add, Remove and Try again with an answer landing while the button is down.
//   python3 scripts/check-ui.py -- node dev/plowChatsPress.check.mjs
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

async function check(engine) {
  const browser = await engine.launch();
  const failures = [];
  const expect = (what, got, want) => { if (got !== want) failures.push(`${what}: ${got}, not ${want}`); };
  /** Add agents with the Plow chats listed, and `cmd`'s answers held back while `window.__hold` is set. */
  const open = async (query, cmd) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.setDefaultTimeout(8000);
    await page.goto(`${process.env.YOKE_MOCK_URL}?grok&silent=1&update=none${query}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate((held) => {
      const t = window.__TAURI_INTERNALS__;
      const invoke = t.invoke;
      t.invoke = async (c, ...rest) => {
        const answer = await invoke(c, ...rest);
        if (c === held && window.__hold) await new Promise((r) => { window.__answer = r; });
        return answer;
      };
    }, cmd);
    await page.locator('.bar-act', { hasText: 'Add agents' }).click();
    const dialog = page.getByRole('dialog').first();
    await dialog.getByRole('button', { name: /On this Mac/ }).click();
    await dialog.locator('.type-tile.type-plow').click();
    await dialog.locator('.bots .chat-picks, .bots .notice').first().waitFor();
    return { page, bots: dialog.locator('.bots') };
  };
  /** Press Add on a chat and leave its list waiting for the answer. */
  const addHeld = async ({ page, bots }) => {
    await page.evaluate(() => { window.__hold = true; });
    await bots.locator('.pick:not(.added)').first().click();
    await page.waitForFunction(() => window.__answer);
  };
  /** The held answer lands, and what it draws is given time to. */
  const answer = (page) => page.evaluate(async () => {
    window.__hold = false;
    window.__answer();
    await new Promise((r) => setTimeout(r, 50));
  });
  const pressDuring = async (page, on) => {
    await on.scrollIntoViewIfNeeded();
    await on.hover();
    await page.mouse.down();
    await answer(page);
    await page.mouse.up();
    await page.waitForTimeout(200);
  };

  const runs = {
    async 'Other chats, answered during the press'() {
      const at = await open('', 'get_settings');
      await addHeld(at);
      await pressDuring(at.page, at.bots.locator('.other-chats > summary'));
      expect('Other chats open, answered during the press', await at.bots.locator('.other-chats').evaluate((d) => d.open), true);
      expect('the add shows once the press is over', await at.bots.locator('.aliases > li').count(), 2);
    },
    async 'Other chats, answered on the click'() {
      const at = await open('', 'get_settings');
      await addHeld(at);
      await at.page.evaluate(() => window.addEventListener('click', () => { window.__hold = false; window.__answer(); }, { once: true }));
      await at.bots.locator('.other-chats > summary').click();
      await at.page.waitForTimeout(200);
      expect('Other chats open, answered on the click', await at.bots.locator('.other-chats').evaluate((d) => d.open), true);
      expect('the add shows after the click', await at.bots.locator('.aliases > li').count(), 2);
    },
    async 'Remove'() {
      const at = await open('', 'get_settings');
      await addHeld(at);
      await pressDuring(at.page, at.bots.locator('.aliases > li', { hasText: '@grok' }).getByRole('button', { name: 'Remove' }));
      expect('@grok rows after Remove', await at.bots.locator('.alias', { hasText: /^@grok$/ }).count(), 0);
    },
    async 'Add'() {
      const at = await open('', 'get_settings');
      await at.bots.locator('.other-chats > summary').click();
      await addHeld(at);
      // Your chat with just you: adding it asks nothing first.
      await pressDuring(at.page, at.bots.locator('.other-chats .pick', { hasText: 'Just you' }));
      expect('agents added after a second Add', await at.bots.locator('.aliases > li').count(), 3);
    },
    async 'Try again'() {
      const at = await open('&chats=error', 'get_settings');
      await at.page.evaluate(() => { window.__hold = true; window.__lists = 0; });
      await at.bots.locator('.aliases').getByRole('button', { name: 'Remove' }).click();
      await at.page.waitForFunction(() => window.__answer);
      await at.page.evaluate(() => {
        const t = window.__TAURI_INTERNALS__, invoke = t.invoke;
        t.invoke = (c, ...rest) => { if (c === 'list_plow_chats') window.__lists++; return invoke(c, ...rest); };
      });
      await pressDuring(at.page, at.bots.getByRole('button', { name: 'Try again' }));
      expect('lists read after Try again', await at.page.evaluate(() => window.__lists), 1);
    },
  };
  for (const [name, run] of Object.entries(runs)) await run().catch((e) => failures.push(`${name}: ${e.message}`));
  await browser.close();
  return failures;
}

const results = await Promise.all([chromium, webkit].map(async (e) => [e.name(), await check(e)]));
for (const [name, failures] of results) console.log(`${name}:`, failures.length ? failures : 'every press was kept');
assert.ok(results.every(([, f]) => !f.length), 'a press was lost');
