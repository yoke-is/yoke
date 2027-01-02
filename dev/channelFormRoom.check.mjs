// Headless check, in Chromium and WebKit, that New group or New channel and the terminal fit a small
// window together: the message box keeps its whole height with Send in reach, the form scrolls to its
// Add, and the chat is where the reader left it once the form closes. A long draft gives way too.
//   python3 scripts/check-ui.py --timeout 300 -- node dev/channelFormRoom.check.mjs [OUT_DIR]
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { screenshotFolder } from './screenshotFolder.mjs';

const out = await screenshotFolder(process.argv[2]);
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const failures = [];
await Promise.all([chromium, webkit].map(async (engine) => {
  const browser = await engine.launch();
  for (const [width, height] of [[760, 520], [700, 480]]) for (const [what, field] of [['New group', 'Group name'], ['New channel', 'Channel name']]) {
    const at = `${engine.name()} ${width}x${height} ${what}`;
    const page = await browser.newPage({ viewport: { width, height } });
    try {
      await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&relay=up&members=3&dms`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      await page.locator('.composer-wrap button[aria-label="Terminal"]').click();
      await page.locator('.term-drawer').waitFor();
      await page.locator('.thread .msg').first().waitFor({ state: 'attached' });
      // The app puts the reader's place back for a moment after the drawer opens, then notes a new one.
      await page.waitForTimeout(1000);
      await page.evaluate(() => { document.querySelector('.thread').scrollTop = 60; });
      await page.waitForTimeout(500);
      const scrolled = () => page.evaluate(() => Math.round(document.querySelector('.thread').scrollTop));
      const place = await scrolled();
      assert.ok(Math.abs(place - 60) <= 1, `${at}: the chat is scrolled up, at ${place}`);

      // From the chat's top to its first message, and all it scrolls.
      const laid = () => page.evaluate(() => { const t = document.querySelector('.thread'); return [t.querySelector('.msg').getBoundingClientRect().top - t.getBoundingClientRect().top, t.scrollHeight - t.scrollTop].map(Math.round); });
      const before = await laid();

      const open = page.getByRole('button', { name: what });
      const name = page.getByRole('textbox', { name: field });
      const fits = async (when) => {
        const r = await page.evaluate(() => {
          const box = (s) => { const r = document.querySelector(s).getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom) }; };
          // The prompt line's mark for the newest message, half beside the message box.
          const markWhole = () => {
            const m = document.querySelector('.rail-line i.cur').getBoundingClientRect();
            return [m.top + 1, m.bottom - 1].every((y) => document.elementFromPoint(m.x + m.width / 2, y)?.closest('.rail'));
          };
          const send = [...document.querySelectorAll('.composer-wrap button')].filter((b) => b.textContent === 'Send').pop();
          const s = send.getBoundingClientRect();
          return { list: box('.channels'), composer: box('.composer-wrap'), words: box('.composer-wrap .vc-field'), send: { top: Math.round(s.top), bottom: Math.round(s.bottom) }, drawer: box('.term-drawer'), chatOver: !!document.elementFromPoint(document.querySelector('.composer-wrap').getBoundingClientRect().left + 5, box('.composer-wrap').top + 8)?.closest('.thread-box'), mark: markWhole(), pressed: send.contains(document.elementFromPoint(s.x + s.width / 2, s.y + s.height / 2)) };
        });
        const seen = `${at}, ${when}: ${JSON.stringify(r)}`;
        assert.ok(r.pressed, `Send can be pressed. ${seen}`);
        assert.ok(!r.chatOver, `the chat ends above the message box. ${seen}`);
        assert.ok(r.mark, `the mark beside the message box is whole. ${seen}`);
        assert.ok(r.list.bottom <= r.composer.top + 1 && r.words.bottom <= r.send.top && r.send.bottom < r.composer.bottom && r.composer.bottom <= r.drawer.top + 1 && r.drawer.bottom <= height + 1, `nothing lies over the message box. ${seen}`);
      };
      await open.press('Enter');
      await name.waitFor();
      await page.waitForFunction((label) => document.activeElement?.getAttribute('aria-label') === label, field);
      await fits('form open');
      assert.deepEqual(await laid(), before, `${at}: the chat's messages stay where they were in it`);
      await page.screenshot({ path: join(out, `form-${engine.name()}-${width}x${height}-${what.replace(' ', '-')}${tag}.png`) });

      // Down to Add with the wheel alone.
      const inList = (s) => page.evaluate((s) => {
        const r = document.querySelector(s).getBoundingClientRect(), l = document.querySelector('.channels').getBoundingClientRect();
        return r.top >= l.top - 1 && r.bottom <= l.bottom + 1;
      }, s);
      assert.ok(await inList('.channel-input'), `${at}: the name shows as the form opens`);
      const l = await page.locator('.channels').boundingBox();
      await page.mouse.move(l.x + l.width / 2, l.y + l.height / 2);
      await page.mouse.wheel(0, 600);
      await page.waitForTimeout(500);
      assert.ok(await inList('.channel-form .primary'), `${at}: the wheel brings Add into view`);
      const put = () => page.evaluate(() => { const r = document.querySelector('.channel-form .primary').getBoundingClientRect(); return [r.top, r.left].map(Math.round); });
      const atAdd = await put();
      // A box scrolls by whole pixels, so each channel that comes can move it by part of one.
      const stays = async (when) => {
        const now = await put();
        assert.ok(now.every((n, i) => Math.abs(n - atAdd[i]) <= 2), `${at}: ${when} leaves the form where it was on screen: ${now}, not ${atAdd}`);
      };
      for (const [focused, channel] of [['the name', 'interviews'], ['Add', 'customer-research']]) {
        if (focused === 'Add') await page.locator('.channel-form .primary').evaluate((b) => b.focus({ preventScroll: true }));
        await page.evaluate(async () => { (await import('/src/app.ts')).render(); });
        await page.waitForTimeout(500);
        await stays(`a redraw with ${focused} focused`);
        await page.evaluate(async (name) => {
          const { emit } = await import('/@id/@tauri-apps/api/event'), id = (await import('/src/app.ts')).state.selected;
          await window.__TAURI_INTERNALS__.invoke('channel_add', { id, name });
          await emit('channels-changed', id);
        }, channel);
        await page.locator('.channel-row', { hasText: channel }).waitFor({ state: 'attached' });
        await page.waitForTimeout(500);
        await stays(`a channel added before it, with ${focused} focused,`);
      }

      await name.press('Escape');
      await page.locator('.channel-form').waitFor({ state: 'detached' });
      await page.waitForTimeout(500);
      assert.ok(Math.abs(await scrolled() - place) <= 1, `${at}: the chat is where it was: ${await scrolled()}, not ${place}`);

      await page.locator('.composer-wrap .vc-text').first().fill(Array.from({ length: 16 }, (_, i) => `line ${i + 1}`).join('\n'));
      await open.press('Enter');
      await name.waitFor();
      await page.waitForTimeout(300);
      await fits('with a long draft');
      console.log(`ok ${at}`);
    } catch (e) {
      failures.push(at);
      console.log(`FAIL ${at}: ${e.message}`);
      await page.screenshot({ path: join(out, `form-fail-${engine.name()}-${width}-${what.replace(' ', '-')}${tag}.png`) });
    }
    await page.close();
  }
  await browser.close();
}));
assert.deepEqual(failures, []);
