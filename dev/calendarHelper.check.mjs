// Headless check: people settle on a time to talk again, the Concierge suggests it, and the card
// shows the right time in the reader's own zone. Nothing reaches the calendar until they press the
// button; then the test calendar holds that one event at that moment. A suggestion whose day doesn't
// exist offers nothing to add.
//   python3 scripts/check-ui.py -- node dev/calendarHelper.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? 'evidence/calendar-helper';
await mkdir(out, { recursive: true });

/** The events a calendar app would take from the files it was given. */
const eventsIn = (files) => files.map((text) => {
  const field = (name) => new RegExp(`^${name}:(.*)$`, 'm').exec(text.replace(/\r\n /g, '').replace(/\r/g, ''))?.[1];
  const when = (s) => new Date(s.replace(/(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z/, '$1-$2-$3T$4:$5:$6Z')).toISOString();
  return { title: field('SUMMARY').replace(/\\(.)/g, '$1'), from: when(field('DTSTART')), to: when(field('DTEND')) };
});

for (const [name, type] of Object.entries({ chromium, webkit })) {
  const browser = await type.launch({ headless: true });
  try {
    for (const [zone, width, shown] of [['America/Los_Angeles', 1280, 'Wed, Dec 30, 3:00 – 3:30 PM PST'], ['America/New_York', 760, 'Wed, Dec 30, 6:00 – 6:30 PM EST']]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 2, timezoneId: zone, locale: 'en-US', colorScheme: width < 1000 ? 'dark' : 'light' });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${process.env.YOKE_MOCK_URL}?meet&silent=1&update=none`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      const cards = page.locator('.meeting-card');
      await cards.nth(1).waitFor();
      assert.equal(await cards.count(), 2);

      const card = cards.nth(0);
      assert.equal(await card.locator('.meeting-when').innerText(), shown);
      const calendar = () => page.evaluate(() => window.__calendar ?? []);
      assert.deepEqual(await calendar(), [], 'nothing is added on its own');
      const msg = page.locator('.msg[data-msg^="01MA2R7PVQZH4EQDN36ZJBBQ9B"]');
      assert.doesNotMatch(await msg.innerText(), /yoke:meet/);
      await msg.screenshot({ path: `${out}/${name}-${width}-suggested.png` });

      await card.getByRole('button', { name: 'Add to my calendar' }).click();
      await card.getByText('Opened in your calendar app. Confirm it there to add it.').waitFor();
      assert.deepEqual(eventsIn(await calendar()), [{ title: 'Talk again, about the book', from: '2026-12-30T23:00:00.000Z', to: '2026-12-30T23:30:00.000Z' }]);
      await msg.screenshot({ path: `${out}/${name}-${width}-opened.png` });

      // A Mac with no calendar app: plain words, no raw error, and the button still there.
      await page.evaluate(() => { window.__calendarFails = true; });
      await card.getByRole('button', { name: 'Add to my calendar' }).click();
      await card.getByRole('alert').getByText("Yoke couldn't open a calendar app.").waitFor();
      assert.doesNotMatch(await card.innerText(), /zqxv/);

      assert.match(await cards.nth(1).innerText(), /its time couldn't be read/);
      assert.equal(await cards.nth(1).getByRole('button').count(), 0);
      assert.ok(await page.evaluate(() => [...document.querySelectorAll('.meeting-card')].every((c) => c.scrollWidth <= c.clientWidth)), 'the card fits');
      assert.deepEqual(errors, []);
      await context.close();
    }
    console.log(`${name}: ok`);
  } finally {
    await browser.close();
  }
}
