// The message box's @ menu and the emoji names after a colon tell a screen reader which row is
// chosen, while focus stays in the box, and stop once the list closes, whatever closes it.
//   python3 scripts/check-ui.py -- node dev/menuActiveOption.check.mjs
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const MENUS = [{ typed: '@', list: '.mentions' }, { typed: ':hap', list: '.emoji-suggestions' }];
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?calm&silent&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const box = page.locator('.vc-box .vc-text');
    await box.click();
    for (const { typed, list } of MENUS) {
      const menu = page.locator(list);
      const said = `${engine.name()} ${typed}`;
      const open = async () => {
        await box.press('ControlOrMeta+a');
        await page.keyboard.type(`hi ${typed}`);
        await menu.waitFor();
      };
      /** The row the box points at, which must be the one its list says is selected. */
      const chosen = async () => {
        assert.match(await box.ariaSnapshot(), /^- combobox "Message" \[expanded\]/, `${said}: the box says its list is open`);
        const row = await box.evaluate((b) => {
          const at = document.getElementById(b.getAttribute('aria-activedescendant'));
          return document.getElementById(b.getAttribute('aria-controls'))?.contains(at) ? { id: at.id, selected: at.ariaSelected } : null;
        });
        assert.equal(row?.selected, 'true', `${said}: the box points at the chosen row`);
        assert.equal((await menu.ariaSnapshot()).match(/\[selected\]/g)?.length, 1, `${said}: one row is selected`);
        return row.id;
      };
      await open();
      const first = await chosen();
      await page.keyboard.press('ArrowDown');
      const second = await chosen();
      assert.notEqual(second, first, `${said}: Down moves it`);
      await page.evaluate(async () => (await import('/src/app.ts')).render());
      await page.waitForTimeout(100);
      assert.equal(await chosen(), second, `${said}: a redraw keeps it`);
      await page.keyboard.press('ArrowUp');
      assert.equal(await chosen(), first, `${said}: Up moves it back`);

      const closes = {
        'a choice': () => page.keyboard.press('Enter'),
        Escape: () => page.keyboard.press('Escape'),
        'a click elsewhere': () => page.locator('.vc-modes').click({ position: { x: 1, y: 1 } }),
        'deleting what opened it': async () => { for (const _ of typed) await page.keyboard.press('Backspace'); },
        Send: () => page.locator('.vc-send').click(),
      };
      for (const [how, close] of Object.entries(closes)) {
        await open();
        await chosen();
        await close();
        await menu.waitFor({ state: 'hidden' });
        assert.match(await box.ariaSnapshot(), /^- textbox "Message"/, `${said}: a plain box after ${how}`);
        assert.deepEqual(await box.evaluate((b) => ['aria-activedescendant', 'aria-controls', 'aria-expanded'].filter((a) => b.hasAttribute(a))), [], `${said}: nothing left after ${how}`);
        await box.click();
      }
    }
    assert.deepEqual(errors, []);
    console.log(`${engine.name()}: ok`);
  } finally {
    await browser.close();
  }
}
