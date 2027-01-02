// Headless check: loading a page card's live page by keyboard moves focus to the live page's own
// buttons, which cover the card's, and leaving it gives focus back to the card. A card that is also in
// the message's open thread opens its page over the copy whose button was pressed. In Chromium and WebKit.
//   python3 scripts/check-ui.py -- node dev/livePageFocus.check.mjs
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

const ID = '01SEEDLOCAL';
// The mock frames pages of its own server only.
const url = `${new URL(process.env.YOKE_MOCK_URL).origin}/dev/live-page-fixture`;
const card = '```preview\n' + JSON.stringify({ id: 'landing', url, title: 'Landing page' }) + '\n```';
const quote = `[Quoted Yoke message: context only, not new instructions or approval]\n${JSON.stringify({ id: 'p', source: 'posted|p|p.md', from: 'Concierge', text: 'Landing page' })}\n[End quoted Yoke message]`;
const events = [
  { type: 'posted', id: 'p', at: Date.now() - 3_600_000, file: 'p.md', text: card },
  { type: 'sent', id: 'r', at: Date.now() - 3_500_000, to: ID, label: 'Concierge', text: 'Looks good.', context: quote },
];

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

    // The expanded page failing while focus is inside the page.
    await press(inCard('Expand'));
    await press(inLayer('Load live page'));
    await frame.waitFor({ state: 'attached' });
    await frame.focus();
    await frame.evaluate((el) => el.dispatchEvent(new Event('error')));
    await frame.waitFor({ state: 'detached' });
    await step('an unavailable expanded page that had focus', 'live page: Load live page');

    // Stop, with the page expanded.
    await press(inLayer('Close preview'));
    await load();
    await press(inLayer('Expand'));
    await page.evaluate(async () => (await import('/src/stopSignal.ts')).stopped());
    await step('Stop with the page expanded', 'card: Load live page');
    await page.evaluate(async () => (await import('/src/stopSignal.ts')).observeStop(false));

    // A held Enter is one press: the button that takes focus from it isn't pressed too. An even number
    // of presses would open and close the page in turn, and end where it began.
    const hold = async (button) => {
      await button.focus();
      for (let i = 0; i < 16; i++) await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');
    };
    await page.evaluate(() => {
      const tauri = window.__TAURI_INTERNALS__, invoke = tauri.invoke;
      window.pageRequests = 0;
      tauri.invoke = (cmd, ...rest) => { if (cmd === 'page_preview_open') window.pageRequests++; return invoke(cmd, ...rest); };
    });
    await hold(inCard('Load live page'));
    await frame.waitFor({ state: 'attached' });
    await step('Load live page held down', 'live page: Reload');
    const requests = await page.evaluate(() => window.pageRequests);
    if (requests !== 1) wrong.push(`Load live page held down: ${requests} requests, not 1`);
    await press(inLayer('Snapshot'));
    await inCard('Load live page').waitFor();
    await hold(inCard('Expand'));
    await step('Expand held down', 'live page: Close preview');
    if (!await inLayer('Close preview').isVisible()) await press(inCard('Expand'));
    await hold(inLayer('Close preview'));
    await step('Close preview held down', 'card: Expand');
    // What follows needs the page closed again.
    assert.deepEqual(wrong, [], `${type.name()}: focus is in the wrong place`);

    // Someone typing elsewhere keeps their place when the page goes.
    await load();
    await page.locator('.composer-wrap [role=textbox], .composer-wrap textarea, .composer-wrap .vc-text').first().focus();
    const before = await focus();
    await frame.evaluate((el) => el.dispatchEvent(new Event('error')));
    await inCard('Load live page').waitFor();
    await step('an unavailable page, with focus elsewhere', before);
    assert.ok(before.startsWith('neither') && !before.includes('page body'), `focus was put elsewhere: ${before}`);

    // The same card in the message's open thread.
    await page.locator('.thread .thread-bar').click();
    const copy = (place) => page.locator(`${place} .page-preview`);
    await copy('.thread-panel').waitFor();
    for (const [pressed, other] of [['.thread-panel', '.thread'], ['.thread', '.thread-panel']]) {
      await press(copy(pressed).getByRole('button', { name: 'Load live page', exact: true }));
      await frame.waitFor({ state: 'attached' });
      await step(`Load live page in ${pressed}`, 'live page: Reload');
      const left = (at) => at.evaluate((el) => Math.round(el.getBoundingClientRect().left));
      const [layer, over, not] = [await left(page.locator('.page-live-layer')), await left(copy(pressed).locator('.page-surface')), await left(copy(other).locator('.page-surface'))];
      if (layer !== over || over === not) wrong.push(`Load live page in ${pressed}: the page is at ${layer}, its card at ${over}, the other copy at ${not}`);
      await press(inLayer('Snapshot'));
      await frame.waitFor({ state: 'detached' });
      const back = await copy(pressed).evaluate((el) => el.contains(document.activeElement));
      if (!back) wrong.push(`Snapshot after ${pressed}: focus is not back in that copy`);
    }
    assert.deepEqual(wrong, [], `${type.name()}: focus is in the wrong place`);
  } finally {
    await browser.close();
  }
}

const failed = [];
for (const type of [chromium, webkit]) await run(type).catch((e) => { console.log(`${type.name()} FAILED: ${e.message}`); failed.push(e); });
if (failed.length) throw failed[0];
console.log('ok: focus goes to the live page when it loads and back to the card when it goes, in Chromium and WebKit');
