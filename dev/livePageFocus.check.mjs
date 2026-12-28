// Headless check: loading a page card's live page by keyboard moves focus to the live page's own
// buttons, which cover the card's, and leaving it gives focus back to the card. In Chromium and WebKit.
//   python3 scripts/check-ui.py -- node dev/livePageFocus.check.mjs
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

const ID = '01SEEDLOCAL';
// The mock frames pages of its own server only.
const url = `${new URL(process.env.YOKE_MOCK_URL).origin}/dev/live-page-fixture`;
const card = '```preview\n' + JSON.stringify({ id: 'landing', url, title: 'Landing page' }) + '\n```';
const events = [{ type: 'posted', id: 'p', at: Date.now() - 3_600_000, file: 'p.md', text: card }];

async function run(type) {
  const browser = await type.launch({ headless: true });
  const wrong = [];
  try {
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
    await page.route(url, (route) => route.fulfill({ contentType: 'text/html', body: '<h1>Landing page</h1>' }));
    await page.addInitScript(([id, seeded]) => localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(seeded)), [ID, events]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(async (id) => { const app = await import('/src/app.ts'); app.select(id); await app.setView('chat'); }, ID);
    const inCard = (name) => page.locator('.thread .page-preview .page-tools').getByRole('button', { name, exact: true });
    const inLayer = (name) => page.locator('.page-live-layer .page-live-tools').getByRole('button', { name, exact: true });
    const frame = page.locator('.page-live-layer iframe');
    await inCard('Load live page').waitFor();

    /** Where focus is once the page has drawn, as `card: Name` or `live page: Name`. */
    const focus = async () => {
      await page.waitForTimeout(150);
      return page.evaluate(() => {
        const el = document.activeElement;
        const place = el.closest('.page-live-layer') ? 'live page' : el.closest('.page-preview') ? 'card' : 'neither';
        return `${place}: ${el === document.body ? 'the page body' : el.textContent}${getComputedStyle(el).visibility === 'hidden' ? ' (hidden)' : ''}`;
      });
    };
    const step = async (what, want) => { const got = await focus(); if (got !== want) wrong.push(`${what}: ${got}, not ${want}`); };
    const press = async (button) => { await button.focus(); await page.keyboard.press('Enter'); };
    const load = async (from = 'Load live page') => { await press(inCard(from)); await frame.waitFor({ state: 'attached' }); };

    await load();
    await step('Load live page', 'live page: Reload');
    await page.keyboard.press('Enter');
    await step('a second Enter', 'live page: Reload');
    assert.equal(await frame.count(), 1, 'a second Enter leaves the page live');
    await press(inLayer('Snapshot'));
    await inCard('Load live page').waitFor();
    await step('Snapshot', 'card: Snapshot');

    await load('Reload');
    await step('Reload', 'live page: Reload');
    await frame.evaluate((el) => el.dispatchEvent(new Event('error')));
    await inCard('Load live page').waitFor();
    await step('an unavailable page', 'card: Reload');

    // Focus inside the page itself comes back too.
    await load();
    await frame.focus();
    await frame.evaluate((el) => el.dispatchEvent(new Event('error')));
    await inCard('Load live page').waitFor();
    await step('an unavailable page that had focus', 'card: Load live page');

    await press(inCard('Expand'));
    await step('Expand', 'live page: Close preview');
    await press(inLayer('Load live page'));
    await frame.waitFor({ state: 'attached' });
    await step('Load live page in the expanded page', 'live page: Reload');
    await press(inLayer('Close preview'));
    await step('Close preview with the page still live', 'live page: Expand');
    await press(inLayer('Expand'));
    await press(inLayer('Snapshot'));
    await step('Snapshot in the expanded page', 'live page: Snapshot');
    await press(inLayer('Close preview'));
    await inCard('Expand').waitFor();
    await step('Close preview', 'card: Expand');

    // Someone typing elsewhere keeps their place when the page goes.
    await load();
    await page.locator('.composer-wrap [role=textbox], .composer-wrap textarea, .composer-wrap .vc-text').first().focus();
    const before = await focus();
    await frame.evaluate((el) => el.dispatchEvent(new Event('error')));
    await inCard('Load live page').waitFor();
    await step('an unavailable page, with focus elsewhere', before);
    assert.ok(before.startsWith('neither') && !before.includes('page body'), `focus was put elsewhere: ${before}`);
    assert.deepEqual(wrong, [], `${type.name()}: focus is in the wrong place`);
  } finally {
    await browser.close();
  }
}

const failed = [];
for (const type of [chromium, webkit]) await run(type).catch((e) => { console.log(`${type.name()} FAILED: ${e.message}`); failed.push(e); });
if (failed.length) throw failed[0];
console.log('ok: focus goes to the live page when it loads and back to the card when it goes, in Chromium and WebKit');
