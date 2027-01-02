// The + on the Groups and Channels headings makes one. It shows while the heading is pointed at, while
// it has keyboard focus and while its form is open, and always on a touch screen. An invited person,
// who can make neither, has none. In Chromium and WebKit, light and dark.
//   python3 scripts/check-ui.py -- node dev/headingPlus.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const HOST = 'signedin=1&members=3&dms';
await Promise.all([['chromium', chromium], ['webkit', webkit]].map(async ([engine, launcher]) => {
  const browser = await launcher.launch({ headless: true });
  try {
    for (const colorScheme of ['light', 'dark']) for (const [name, width, query, touch] of [
      ['wide', 1280, HOST], ['narrow', 760, HOST], ['touch', 1024, HOST, true],
      ['joined', 1280, 'mode=guest&access=collaborator'], ['joined-phone', 390, 'mode=guest&access=owner', true],
    ]) {
      const page = await browser.newPage({ viewport: { width, height: 820 }, deviceScaleFactor: 2, colorScheme, hasTouch: !!touch, isMobile: !!touch });
      const at = `${engine} ${colorScheme} ${name}`;
      const shot = (what) => page.screenshot({ path: join(out, `heading-plus-${engine}-${colorScheme}-${name}-${what}${tag}.png`) });
      await page.goto(`${process.env.YOKE_MOCK_URL}?silent=1&update=none&relay=up&${query}`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      const nav = page.locator('nav.channels');
      await nav.locator('.channel-row').first().waitFor();
      if (!query.includes('guest')) await nav.locator('.dm-row').first().waitFor();
      await page.mouse.move(width / 2, 5);
      await shot('rest');
      const pluses = nav.getByRole('button', { name: /^New (group|channel)$/ });
      if (query.includes('guest')) {
        assert.equal(await pluses.count(), 0, `${at}: an invited person can make neither`);
        await page.close();
        continue;
      }
      // Read in one step, as the chat redraws.
      const seen = () => page.evaluate(() => [...document.querySelectorAll('nav.channels .channels-head button')].map((b) => {
        const [r, head, words] = [b, b.parentElement, b.previousElementSibling].map((e) => e.getBoundingClientRect());
        return { says: b.title, shown: getComputedStyle(b).opacity === '1', onLine: Math.abs((r.top + r.bottom - words.top - words.bottom) / 2) <= 1.5 && r.right <= head.right && r.left >= words.right, height: head.height };
      }));
      const shows = async (want, why) => {
        const now = await seen();
        assert.deepEqual(now.map((b) => [b.says, b.shown, b.onLine]), [['New group', want[0], true], ['New channel', want[1], true]], `${at}: ${why}`);
        return now.map((b) => b.height);
      };
      const heights = await shows(touch ? [true, true] : [false, false], 'at rest');
      const plain = await nav.locator('section[aria-label="Direct messages"] .channels-head').evaluate((e) => e.getBoundingClientRect().height);
      assert.deepEqual(heights, [plain, plain], `${at}: a heading with a + is as tall as one without`);

      if (!touch) {
        for (const [i, title] of ['Groups', 'Channels'].entries()) {
          await nav.locator('.channels-head', { hasText: title }).hover();
          await shows([i === 0, i === 1], `${title} pointed at`);
          if (i === 1) await shot('pointed');
        }
        // A channel's own row brings up none.
        await nav.locator('.channel-row').first().hover();
        await shows([false, false], 'a channel pointed at');
        await page.mouse.move(width / 2, 5);
      }
      for (const [i, [says, field]] of [['New group', 'Group name'], ['New channel', 'Channel name']].entries()) {
        const only = touch ? [true, true] : [i === 0, i === 1];
        // The button on the page now: a redraw can replace the one just found.
        await page.waitForFunction((t) => { const b = document.querySelector(`nav.channels [title="${t}"]`); b?.focus(); return !!b && document.activeElement === b; }, says);
        // Away and back by keyboard, as a script's own focus may not count as the keyboard's.
        await page.keyboard.press(engine === 'webkit' ? 'Alt+Tab' : 'Tab');
        await page.keyboard.press(engine === 'webkit' ? 'Alt+Shift+Tab' : 'Shift+Tab');
        assert.equal(await page.evaluate(() => document.activeElement?.title), says, `${at}: the keyboard reaches ${says}`);
        await shows(only, `${says} has keyboard focus`);
        await page.keyboard.press('Enter');
        const input = nav.getByRole('textbox', { name: field });
        await input.waitFor();
        const inInput = (label) => page.waitForFunction((l) => document.activeElement?.getAttribute('aria-label') === l, label, { timeout: 3_000 });
        await inInput(field);
        await page.keyboard.type('Launch');
        await shows(only, `${says}'s form is open`);
        const under = await page.evaluate(() => { const f = document.querySelector('.channel-form').getBoundingClientRect(), h = document.querySelector('nav.channels [aria-expanded="true"]').parentElement.getBoundingClientRect(); return f.top - h.bottom; });
        assert.ok(under >= 0 && under < 12, `${at}: the form is right under its heading (${under}px)`);
        if (i === 1) await shot('form');
        // Writing in the message box with the form open keeps the caret there through a redraw.
        const box = page.locator('.composer-wrap .vc-text');
        await box.click();
        await page.evaluate(async () => { (await import('/src/app.ts')).render(); await new Promise((r) => setTimeout(r, 100)); });
        assert.ok(await box.evaluate((e) => e === document.activeElement), `${at}: a redraw took the caret from the message box`);
        await input.click();
        assert.equal(await input.inputValue(), 'Launch', `${at}: the name typed is kept`);
        await page.keyboard.press('Escape');
        await input.waitFor({ state: 'detached' });
        assert.equal(await page.evaluate(() => document.activeElement?.title), says, `${at}: closed, focus goes back to the +`);
        // Ticking a box redraws the form. Focus stays on the box, so Escape closes the form from there.
        const plus = nav.getByRole('button', { name: says });
        const cls = () => page.evaluate(() => document.activeElement?.className);
        const redraw = () => page.evaluate(async () => { (await import('/src/app.ts')).render(); await new Promise((r) => setTimeout(r, 150)); });
        for (const box of i === 0 ? ['channel-person'] : ['channel-every', 'channel-everyone']) for (const by of ['keyboard', 'mouse']) {
          await plus.click();
          await inInput(field);
          const tick = nav.locator(`.${box}`).first(), was = await tick.isChecked();
          if (by === 'mouse') await tick.click();
          else {
            await page.waitForFunction((c) => { const b = document.querySelector(`.channel-form .${c}`); b?.focus(); return !!b && document.activeElement === b; }, box);
            await page.keyboard.press('Space');
          }
          await redraw();
          assert.deepEqual([await tick.isChecked(), await cls()], [!was, box], `${at}: ${box} ticked by ${by} keeps focus`);
          await page.keyboard.press('Escape');
          await input.waitFor({ state: 'detached', timeout: 3_000 }).catch(() => assert.fail(`${at}: Escape on ${box} ticked by ${by} closes nothing`));
          assert.equal(await page.evaluate(() => document.activeElement?.title), says, `${at}: and focus goes back to the +`);
        }
        await plus.click();
        await inInput(field);
        await nav.getByRole('button', { name: 'Add', exact: true }).click();
        await nav.getByRole('alert').waitFor();
        await inInput(field);
        await page.keyboard.press('Escape');
        await input.waitFor({ state: 'detached' });
        // Opened at the very end of a long list, the form comes into view.
        // By a stylesheet, as a redraw replaces the list.
        const short = await page.addStyleTag({ content: `nav.channels { max-height: ${await page.evaluate((t) => {
          const list = document.querySelector('nav.channels');
          return document.querySelector(`nav.channels [title="${t}"]`).parentElement.getBoundingClientRect().bottom - list.getBoundingClientRect().top + list.scrollTop + 4;
        }, says)}px !important; }` });
        await page.waitForFunction((t) => { const b = document.querySelector(`nav.channels [title="${t}"]`); b?.focus({ preventScroll: true }); return !!b && document.activeElement === b; }, says);
        await page.keyboard.press('Enter');
        await inInput(field);
        const [list, form] = await page.evaluate(() => ['nav.channels', '.channel-form'].map((q) => { const r = document.querySelector(q).getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; }));
        const seen = Math.min(form.bottom, list.bottom) - Math.max(form.top, list.top), fits = Math.min(form.bottom - form.top, list.bottom - list.top);
        assert.ok(seen >= fits - 2, `${at}: ${says}'s form opens with ${seen}px of the ${fits}px that fit in view`);
        await page.keyboard.press('Escape');
        await input.waitFor({ state: 'detached' });
        await short.evaluate((el) => { el.remove(); document.activeElement.blur(); });
      }
      if (name === 'narrow') {
        // With the terminal open the list is one line.
        await page.locator('.composer-wrap').getByRole('button', { name: /terminal/i }).first().click();
        await page.locator('main.chat.narrow > .term-drawer').waitFor();
        await nav.locator('.channels-head', { hasText: 'Channels' }).hover();
        await shows([false, true], 'on one line');
        await shot('one-line');
      }
      await page.close();
    }
    console.log(`ok ${engine}: the + on Groups and Channels`);
  } finally {
    await browser.close();
  }
}));
