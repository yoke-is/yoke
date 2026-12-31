// python3 scripts/check-ui.py -- node dev/dmList.check.mjs OUT_DIR
// A project's direct messages are listed below its channels, under a heading that is there with none
// too. Each has the person's photo, else their initials, and its unread count, and opens beside the
// chat, which reads it. The heading's + opens New chat, for someone who can start one. In Chromium and
// WebKit, light and dark, wide, narrow, on one line and as an invited person on a phone.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Use check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';

const HOST = 'signedin=1&members=3&photos';
const GUEST = 'signedin=1&mode=guest';
await Promise.all([['chromium', chromium], ['webkit', webkit]].map(async ([engine, launcher]) => {
  const browser = await launcher.launch({ headless: true });
  try {
    for (const colorScheme of ['light', 'dark']) for (const [name, width, query] of [
      ['wide', 1280, `${HOST}&dms`], ['narrow', 760, `${HOST}&dms`], ['none', 1280, HOST],
      ['joined', 1280, `${GUEST}&access=collaborator&dms`], ['phone', 390, `${GUEST}&access=collaborator&dms`],
      ['phone-none', 390, `${GUEST}&access=collaborator`], ['viewer', 390, `${GUEST}&access=viewer&dms`],
    ]) {
      const phone = width === 390, host = query.startsWith(HOST), some = query.endsWith('dms');
      const page = await browser.newPage({ viewport: { width, height: 820 }, deviceScaleFactor: 2, colorScheme, isMobile: phone, hasTouch: phone });
      const at = `${engine} ${colorScheme} ${name}`;
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      const shot = (what) => page.screenshot({ path: join(output, `dm-list-${engine}-${colorScheme}-${name}${what}${tag}.png`) });
      await page.goto(`${process.env.YOKE_MOCK_URL}?silent=1&update=none&relay=up&${query}`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      const nav = page.locator('nav.channels');
      await nav.locator('.channel-row').first().waitFor({ timeout: 15_000 });
      const section = nav.getByRole('region', { name: 'Direct messages' });
      if (some) await section.locator('.dm-row').first().waitFor({ timeout: 15_000 });
      if (host && some) {
        // One without a photo, and one this window has no name for.
        await page.evaluate(async () => {
          const { call, state } = await import('/src/app.ts');
          for (const to of ['m1', 'gone']) await call('dm_send', { id: state.selected, to, text: 'Hello' });
          await (await import('/src/dm.ts')).refreshDms();
        });
        await section.locator('.dm-row').nth(2).waitFor();
        await section.locator('.dm-row .face').waitFor();
      }
      await page.mouse.move(width / 2, 5);
      await shot('');
      // Read in one step, as the chat redraws.
      const seen = await page.evaluate(() => {
        const nav = document.querySelector('nav.channels'), all = [...document.querySelectorAll('section[aria-label="Direct messages"]')], box = (e) => e.getBoundingClientRect();
        const s = all[0], head = s.querySelector('.channels-head'), add = head.querySelector('button');
        return {
          many: all.length, last: s === nav.lastElementChild, below: box(s).top >= Math.max(...[...nav.querySelectorAll('.channel-row')].map((r) => box(r).bottom)),
          head: box(head).height > 0 && head.textContent, add: add && [add.title, getComputedStyle(add).opacity],
          rows: [...s.querySelectorAll('.dm-row')].map((r) => { const f = r.querySelector('.member-avatar'); return [f.querySelector('.face') ? 'photo' : f.querySelector('svg') ? 'no one' : f.textContent, r.querySelector('.dm-row-name').textContent, r.querySelector('.dm-row-unread')?.textContent ?? '']; }),
          fits: nav.scrollWidth <= nav.clientWidth,
        };
      });
      const rows = !some ? [] : host ? [['PN', 'Priya Nair', ''], ['no one', 'Someone in this project', ''], ['photo', 'Sam Ortiz', '2']] : seen.rows;
      if (host && some) seen.rows.sort((a, b) => a[1].localeCompare(b[1])), rows.sort((a, b) => a[1].localeCompare(b[1]));
      assert.deepEqual(seen, { many: 1, last: true, below: true, head: 'Direct messages', add: name === 'viewer' ? null : ['New direct message', phone ? '1' : '0'], rows, fits: true }, at);
      if (some) {
        const row = section.locator('.dm-row').last();
        const who = await row.locator('.dm-row-name').innerText();
        await row.click();
        await page.locator('aside.dm-panel h3', { hasText: who }).waitFor();
        if (!phone) {
          // Open, it's marked, and reading it clears its count.
          await row.locator('.dm-row-unread').waitFor({ state: 'detached', timeout: 15_000 });
          assert.equal(await row.getAttribute('aria-current'), 'true', `${at}: the open one is marked`);
          await shot('-open');
        }
        await page.evaluate(async () => (await import('/src/dm.ts')).closeDm());
        await page.locator('aside.dm-panel').waitFor({ state: 'detached' });
      }
      if (name !== 'viewer') {
        await section.locator('.channels-head').hover();
        const add = section.getByRole('button', { name: 'New direct message' });
        assert.equal(await add.evaluate((b) => getComputedStyle(b).opacity), '1', `${at}: the + shows while its heading is pointed at`);
        await shot('-pointed');
        if (phone) assert.ok(await add.evaluate((b) => { const r = b.getBoundingClientRect(); return r.width >= 44 && r.height >= 44; }), `${at}: the + is big enough for a finger`);
        // From the keyboard, as WebKit gives a clicked button no focus to go back to.
        await page.waitForFunction(() => { const b = document.querySelector('.dm-add'); b?.focus(); return !!b && document.activeElement === b; });
        await page.keyboard.press('Enter');
        const dialog = page.getByRole('dialog', { name: 'New chat' });
        await dialog.waitFor();
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'detached' });
        assert.equal(await page.evaluate(() => document.activeElement?.title), 'New direct message', `${at}: closed, New chat gives focus back to the +`);
      }
      if (name === 'narrow') {
        // With the terminal open the list is one line.
        await page.locator('.composer-wrap').getByRole('button', { name: /terminal/i }).first().click();
        await page.locator('main.chat.narrow > .term-drawer').waitFor();
        const line = await page.evaluate(() => { const box = (q) => document.querySelector(`nav.channels ${q}`).getBoundingClientRect(); return [box('.channel-row').right, box('.people-list').left, box('.people-list').height]; });
        assert.ok(line[0] < line[1] && line[1] < line[0] + 20 && line[2] < 40, `${at}: on one line, right after the channels (${line})`);
        await shot('-one-line');
      }
      assert.deepEqual(errors, [], `${at}: page errors`);
      await page.close();
    }
    console.log(`ok ${engine}: direct messages are listed below the channels, with photos and unread counts, and the + opens New chat`);
  } finally {
    await browser.close();
  }
}));
