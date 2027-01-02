// Headless check of Edit in a message's ⋯ menu: the box opens with the message's words, a refusal
// keeps what was typed, a saved edit shows the new words marked "edited", and the box says which agent
// is paused meanwhile. With SHOT_TAG=before it only saves the menu as it was.
//   python3 scripts/check-ui.py -- node dev/editMessage.check.mjs OUT_DIR
// Run by hand, like the other dev/*.check.mjs; it is not part of npm test.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const before = process.env.SHOT_TAG === 'before';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const refused of [false, true]) {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 })).newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&silent=1&update=none${refused ? '&edit=refused' : ''}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
    const composer = page.locator('.composer-wrap .vc-text');
    await composer.fill('Ship the relay on Monday.');
    await composer.press('Enter');
    await page.locator('main.chat .msg.me', { hasText: 'Ship the relay' }).waitFor();
    await composer.fill('And the site after it.');
    await composer.press('Enter');
    await page.locator('main.chat .msg.me', { hasText: 'And the site' }).waitFor();
    const msg = page.locator('main.chat .msg.me', { hasText: 'Ship the relay' }).last();
    await msg.scrollIntoViewIfNeeded();
    await msg.hover();
    await msg.locator('.msg-menu > summary').last().click();
    const items = msg.locator('.msg-menu[open] .items');
    await items.locator('.draft-label').waitFor();
    if (before) {
      await page.screenshot({ path: `${out}/before-menu.png` });
      break;
    }
    const labels = await items.locator('button.item:visible').allTextContents();
    assert.deepEqual(labels.slice(0, 3), ['Add to Library', 'Edit', 'Delete'], labels.join(' | '));
    if (!refused) await page.screenshot({ path: `${out}/edit-menu.png` });
    await items.getByRole('menuitem', { name: 'Edit' }).click();
    const dialog = page.locator('dialog.edit-message');
    const box = dialog.getByRole('textbox', { name: 'Message' });
    assert.equal(await box.inputValue(), 'Ship the relay on Monday.');
    await dialog.getByText('Concierge is paused while you edit, and goes on when you save or cancel.').waitFor();
    const save = dialog.getByRole('button', { name: 'Save' });
    assert.equal(await save.isDisabled(), true, 'nothing changed yet');
    await box.fill('Ship the relay on Tuesday.');
    await page.screenshot({ path: `${out}/edit-box${refused ? '-before-refusal' : ''}.png` });
    if (refused) {
      await save.click();
      await dialog.getByRole('alert').getByText("Couldn't save it").waitFor();
      assert.equal(await box.inputValue(), 'Ship the relay on Tuesday.', 'a refusal keeps what was typed');
      await page.screenshot({ path: `${out}/edit-refused.png` });
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      assert.equal(await page.locator('main.chat .message-edited').count(), 0);
    } else {
      await box.press('Meta+Enter');
      await dialog.waitFor({ state: 'detached' });
      const now = page.locator('main.chat .msg.me', { hasText: 'Ship the relay on Tuesday.' });
      await now.locator('.message-edited').waitFor();
      assert.equal(await page.locator('main.chat .msg.me', { hasText: 'on Monday' }).count(), 0);
      await page.mouse.move(5, 5);
      await page.screenshot({ path: `${out}/edited.png` });
    }
    assert.deepEqual(errors, []);
  }
  console.log('edit: menu, box, refusal and the edited mark are right');
} finally {
  await browser.close();
}
