// Headless check of turning drag to capture off: the note under the first three pictures, Got it, Turn off
// and what a drag does then, and the switch in Settings and in a guest's account menu.
//   python3 scripts/check-ui.py -- node dev/dragCapture.check.mjs [OUT_DIR]
// ENGINE=webkit runs it in WebKit, which the Mac app uses.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2];
const browser = await (process.env.ENGINE === 'webkit' ? webkit : chromium).launch({ headless: true });
try {
  for (const [width, height, scheme] of [[1180, 860, 'light'], [1180, 860, 'dark'], [760, 520, 'light']]) {
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, colorScheme: scheme });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const open = async (flags = '') => {
      await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&calm&update=none${flags}`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      if (!flags) await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
    };
    const viewer = page.getByRole('dialog', { name: 'Selection' });
    const note = page.getByRole('region', { name: 'About drag to capture' });
    /** The top of the sidebar, whose corner is empty space in every view. */
    const sideTop = async () => {
      // A redraw can take it away as it is measured.
      let at = null;
      for (let n = 0; !at && n < 50; n++) at = await page.locator('.side-top').boundingBox() ?? await page.waitForTimeout(50) ?? null;
      assert.ok(at, 'the sidebar is on screen');
      return at;
    };
    /** Drag across the top of the sidebar. */
    const drag = async () => {
      const at = await sideTop();
      await page.mouse.move(at.x + 1, at.y + 1);
      await page.mouse.down();
      await page.mouse.move(at.x + at.width + 60, at.y + at.height + 30, { steps: 5 });
      const box = await page.locator('.yk-box').count();
      await page.mouse.up();
      return box;
    };
    const shot = async (name) => { if (out) await page.screenshot({ path: `${out}/drag-capture-${name}-${width}-${scheme}.png` }); };
    const inside = async (locator) => {
      const b = await locator.boundingBox();
      assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.width <= width && b.y + b.height <= height, `inside the window: ${JSON.stringify(b)}`);
    };

    // Three pictures come with the note, the fourth without.
    await open();
    for (const time of [1, 2, 3, 4]) {
      assert.equal(await drag(), 1);
      await viewer.waitFor();
      assert.equal(await note.count(), time <= 3 ? 1 : 0, `picture ${time}`);
      if (time === 1) {
        assert.match(await note.textContent(), /You dragged, so Yoke took a picture.*Experimental/);
        for (const b of ['Got it', 'Turn off']) await inside(note.getByRole('button', { name: b }));
        await inside(viewer.getByRole('button', { name: 'Close image' }));
        await shot('note');
        // The keyboard reaches both answers and stays in the picture's dialog.
        const reached = [];
        for (let n = 0; n < 20; n++) { await page.keyboard.press('Tab'); reached.push(await page.evaluate(() => document.activeElement.closest('.image-dialog') && document.activeElement.textContent)); }
        assert.ok(reached.includes('Got it') && reached.includes('Turn off') && !reached.includes(null), JSON.stringify(reached));
        // It makes way for the drawing tools, and comes back after them.
        await viewer.getByRole('button', { name: 'Sketch', exact: true }).click();
        await page.locator('.viewer-annotation').waitFor();
        assert.equal(await note.count(), 0);
        await viewer.getByRole('button', { name: 'Cancel' }).click();
        await note.waitFor();
        // So it does for the Share options, which leave the picture in view.
        const share = viewer.getByRole('button', { name: /^Share/ }).first();
        await share.click();
        await note.waitFor({ state: 'hidden' });
        const picture = await viewer.locator(':scope > img').boundingBox();
        assert.ok(picture.width > 60 && picture.height > 60, `the picture shows beside Share: ${JSON.stringify(picture)}`);
        await share.click();
        await note.waitFor();
      }
      if (time === 2) {
        // The note's link closes the picture and opens Settings at the switch.
        await note.getByRole('link', { name: 'Settings' }).click();
        await viewer.waitFor({ state: 'detached' });
        await page.getByRole('checkbox', { name: 'Dragging over empty space' }).waitFor();
        assert.equal(await page.getByRole('checkbox', { name: 'Dragging over empty space' }).isChecked(), true);
        continue;
      }
      await page.keyboard.press('Escape');
      await viewer.waitFor({ state: 'detached' });
    }

    // Got it, on the first picture, ends the note for good and keeps the picture.
    await page.evaluate(() => localStorage.removeItem('yoke.drag-capture'));
    await drag();
    await note.getByRole('button', { name: 'Got it' }).click();
    assert.equal(await note.count(), 0);
    assert.equal(await viewer.count(), 1);
    await page.keyboard.press('Escape');
    await open();
    await drag();
    await viewer.waitFor();
    assert.equal(await note.count(), 0);
    await page.keyboard.press('Escape');

    // Turn off closes the picture; drags do nothing from then on, also after a restart.
    await page.evaluate(() => localStorage.removeItem('yoke.drag-capture'));
    await drag();
    await note.getByRole('button', { name: 'Turn off' }).click();
    await viewer.waitFor({ state: 'detached' });
    await page.locator('.toast', { hasText: 'Settings, under Drag to capture' }).waitFor();
    await shot('off');
    // The switch is off too.
    await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'settings' }));
    const box = page.getByRole('checkbox', { name: 'Dragging over empty space' });
    await box.waitFor();
    assert.equal(await box.isChecked(), false);
    await box.scrollIntoViewIfNeeded();
    await shot('settings');
    await open();
    assert.equal(await drag(), 0);
    await page.waitForTimeout(300);
    assert.equal(await viewer.count(), 0);

    // Longer drags from empty space, over chat, the board and Settings: no words are selected on the way or after.
    for (const show of ['chat', 'board', 'settings']) {
      await page.evaluate(async (view) => {
        const app = await import('/src/app.ts');
        if (view === 'settings') app.setMode({ kind: 'settings' }); else { app.setMode({ kind: 'view' }); app.setView(view); }
      }, show);
      await page.waitForTimeout(300);
      const at = await sideTop();
      await page.mouse.move(at.x + 1, at.y + 1);
      await page.mouse.down();
      const chosen = () => page.evaluate(() => getSelection().toString());
      for (const [x, y] of [[0.3, 0.4], [0.6, 0.6], [0.9, 0.9]]) {
        await page.mouse.move(width * x, height * y, { steps: 4 });
        assert.equal(await chosen(), '', `${show}, on the way`);
      }
      await page.mouse.up();
      assert.equal(await chosen(), '', `${show}, after`);
      // The same in one move, as a busy window may see it, from the window's top edge.
      await page.mouse.move(at.x + 20, 5);
      await page.mouse.down();
      await page.mouse.move(width * 0.8, height * 0.8);
      await page.mouse.up();
      assert.equal(await chosen(), '', `${show}, in one move`);
    }

    // A drag from a dialog's edge out onto its backdrop leaves the dialog open, as with the feature on; a click there closes it.
    await page.keyboard.press('Meta+/');
    const sheet = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
    const edge = await sheet.boundingBox();
    await page.mouse.move(edge.x + 4, edge.y + 4);
    await page.mouse.down();
    await page.mouse.move(edge.x - 40, edge.y + 4, { steps: 5 });
    await page.mouse.up();
    await page.waitForTimeout(100);
    assert.equal(await sheet.count(), 1, 'the dialog stays open');
    await page.mouse.click(edge.x - 40, edge.y + 4);
    await sheet.waitFor({ state: 'detached' });

    // On again from Settings: a drag takes a picture, without the note.
    await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'settings' }));
    await box.click();
    assert.equal(await box.isChecked(), true);
    assert.equal(await drag(), 1);
    await viewer.waitFor();
    assert.equal(await note.count(), 0);
    await page.keyboard.press('Escape');

    // A guest's window has no Settings: the note and the account menu say so.
    await page.evaluate(() => localStorage.removeItem('yoke.drag-capture'));
    await open('&mode=guest&access=collaborator');
    await drag();
    assert.match(await note.textContent(), /any time with Drag to capture in the account menu\./);
    await note.getByRole('button', { name: 'Turn off' }).click();
    assert.equal(await drag(), 0);
    await page.locator('.account-row[aria-haspopup], .account-more').first().click();
    const item = (checked) => page.getByRole('menuitemcheckbox', { name: 'Drag to capture', checked });
    await item(false).waitFor();
    await shot('guest-menu-off');
    // By keyboard: the arrows reach it, Space and Return switch it, and the menu and focus stay.
    const focused = () => page.evaluate(() => document.activeElement.textContent);
    for (let n = 0; n < 12 && await focused() !== 'Drag to capture'; n++) await page.keyboard.press('ArrowDown');
    for (const [key, on] of [['Space', true], ['Enter', false], ['Space', true]]) {
      await page.keyboard.press(key);
      await item(on).waitFor();
      assert.equal(await focused(), 'Drag to capture', `focus after ${key}`);
    }
    await shot('guest-menu');
    await page.keyboard.press('Escape');
    await item(true).waitFor({ state: 'detached' });
    assert.equal(await drag(), 1);
    await viewer.waitFor();

    assert.deepEqual(errors, []);
    await context.close();
    console.log(`${width} ${scheme} ok`);
  }
} finally {
  await browser.close();
}
