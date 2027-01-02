// Headless check: Copy logs, from the command palette, cleans the log as it opens and shows it,
// copies exactly that on one press, keeps Tab inside the dialog, then makes a secret link of that
// text, copies it and deletes it, at a wide and a narrow window. While yoke.is makes no links, it
// says so and the copy still works.
//   python3 scripts/check-ui.py -- node dev/copyLogs.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const [name, width, height] of [['wide', 1280, 860], ['narrow', 720, 760]]) {
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2 });
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });

    await page.keyboard.press('Meta+k');
    await page.getByRole('combobox', { name: 'Search commands' }).fill('copy logs');
    await page.getByRole('option', { name: /Copy logs/ }).waitFor();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Copy logs' });
    await dialog.waitFor();
    assert.match(await dialog.locator('p.help').textContent(), /Copying sends nothing anywhere\.$/);
    await dialog.getByRole('status').filter({ hasText: 'This is what Copy logs puts on your clipboard.' }).waitFor();
    const shown = await dialog.locator('pre.copy-logs-text').textContent();
    assert.equal(await dialog.locator('button.copy-logs-make-link').count(), 0, 'no link before a copy');
    // Focus is in the dialog, on Copy logs, and Tab from the last control comes back to the first.
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('copy-logs-copy')), true, 'focus is on Copy logs');
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => !!document.activeElement?.closest('.copy-logs')), true, `${name}: Tab stays in the dialog`);
    }
    await dialog.screenshot({ path: `${out}/copy-logs-${name}-1-open.png` });

    await dialog.locator('button.copy-logs-copy').click();
    await dialog.getByRole('status').filter({ hasText: 'Your Yoke logs have been copied to your clipboard.' }).waitFor();
    assert.equal(await dialog.locator('pre.copy-logs-text').textContent(), shown, 'the copy is the text shown');
    const clipboard = await page.evaluate(() => navigator.clipboard.readText());
    assert.equal(clipboard, shown, 'the box shows exactly what is on the clipboard');
    assert.match(shown, /^Yoke [\d.]+\n/);
    assert.equal(await dialog.locator('button.copy-logs-copy').textContent(), 'Copy again');
    // The dialog fits the window: its buttons stay on screen.
    const box = await dialog.locator('button.copy-logs-copy').boundingBox();
    assert.ok(box && box.x + box.width <= width && box.y + box.height <= height, `${name}: Copy again is on screen`);
    await dialog.screenshot({ path: `${out}/copy-logs-${name}-2-copied.png` });

    await dialog.locator('button.copy-logs-make-link').click();
    const row = dialog.locator('li.copy-logs-link');
    await row.waitFor();
    const url = await row.locator('code').textContent();
    assert.match(url, /^https:\/\/yoke\.is\/logs\/[0-9a-f]{48}$/);
    await row.locator('button.copy-logs-link-copy').click();
    await dialog.getByRole('status').filter({ hasText: 'The link is on your clipboard.' }).waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), url);
    const del = await row.locator('button.copy-logs-link-delete').boundingBox();
    assert.ok(del && del.x + del.width <= width && del.y + del.height <= height, `${name}: Delete link is on screen`);
    await dialog.screenshot({ path: `${out}/copy-logs-${name}-3-link.png` });
    await row.locator('button.copy-logs-link-delete').click();
    await row.waitFor({ state: 'detached' });

    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&logUploadLost`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.keyboard.press('Meta+k');
    await page.getByRole('combobox', { name: 'Search commands' }).fill('copy logs');
    await page.getByRole('option', { name: /Copy logs/ }).waitFor();
    await page.keyboard.press('Enter');
    const uncertain = page.getByRole('dialog', { name: 'Copy logs' });
    const pendingRow = uncertain.locator('li.copy-logs-link');
    await pendingRow.waitFor();
    assert.match(await pendingRow.textContent(), /Upload not confirmed. Delete any stored copy./);
    assert.equal(await pendingRow.locator('button.copy-logs-link-copy').count(), 0);
    assert.equal(await pendingRow.locator('code').count(), 0);
    await uncertain.screenshot({ path: `${out}/copy-logs-${name}-4-unconfirmed.png` });
    await pendingRow.screenshot({ path: `${out}/copy-logs-${name}-unconfirmed-row.png` });
    await pendingRow.locator('button.copy-logs-link-delete').click();
    await pendingRow.waitFor({ state: 'detached' });

    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
    await context.close();
  }
  // Signed out, Make a secret link asks for a sign-in over the dialog; Cancel makes no link, and signing in does.
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const page = await context.newPage();
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.keyboard.press('Meta+k');
  await page.getByRole('combobox', { name: 'Search commands' }).fill('copy logs');
  await page.getByRole('option', { name: /Copy logs/ }).waitFor();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Copy logs' });
  await dialog.locator('button.copy-logs-copy:not(:disabled)').click();
  await dialog.locator('button.copy-logs-make-link').click();
  const step = page.getByRole('dialog', { name: 'Sign up or log in' });
  await step.getByRole('heading', { name: 'Make a secret link' }).waitFor();
  await page.screenshot({ path: `${out}/copy-logs-signed-out.png` });
  await step.getByRole('button', { name: 'Close' }).click();
  await step.waitFor({ state: 'detached' });
  assert.equal(await dialog.locator('li.copy-logs-link').count(), 0, 'no link without a sign-in');
  // By keyboard: focus moves into the step and stays there, Escape closes only it, and focus goes back.
  const at = (sel) => page.evaluate((s) => !!document.activeElement?.closest(s), sel);
  await dialog.locator('button.copy-logs-make-link').focus();
  await page.keyboard.press('Enter');
  await step.waitFor();
  for (let i = 0; i < 5; i++) {
    assert.equal(await at('.signin'), true, `focus is in the Sign in step after ${i} Tabs`);
    await page.keyboard.press('Tab');
  }
  await page.keyboard.press('Escape');
  await step.waitFor({ state: 'detached' });
  assert.equal(await dialog.count(), 1, 'Escape leaves Copy logs open');
  assert.equal(await at('button.copy-logs-make-link'), true, 'focus goes back to Make a secret link');
  await page.keyboard.press('Enter');
  await step.getByRole('button', { name: 'Log in' }).click();
  await step.getByRole('button', { name: 'Open it again' }).waitFor();
  assert.equal(await at('.signin [role="status"]'), true, 'Log in hands focus to what to do in the browser, not the X');
  await page.screenshot({ path: `${out}/copy-logs-waiting.png` });
  await dialog.locator('li.copy-logs-link').waitFor();
  await step.waitFor({ state: 'detached' });
  await context.close();

  // From the sidebar: Escape closes the step and focus goes back to the button that opened it.
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.account button.sign-in').focus();
    await page.keyboard.press('Enter');
    const step = page.getByRole('dialog', { name: 'Sign up or log in' });
    await step.waitFor();
    assert.equal(await page.evaluate(() => !!document.activeElement?.closest('.signin .primary')), true, 'focus moves to Sign up');
    await page.keyboard.press('Escape');
    await step.waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => !!document.activeElement?.matches('.account button.sign-in')), true, 'focus goes back to the sidebar button');
    await context.close();
  }

  // A sign-in that fails, on the first-run screen and over the project window: focus is back on the
  // button pressed, and the reason is an alert that a redraw leaves in place, so it is read out once.
  for (const [where, query] of [['first run', 'mode=fresh&invite=1'], ['window', '']]) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
    const page = await context.newPage();
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent=1&update=none&yokesignin=fail&${query}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await (where === 'window' ? page.locator('.account button.sign-in') : page.getByRole('button', { name: 'Join', exact: true })).click();
    const step = page.locator('.signin');
    await step.getByRole('button', { name: 'Log in' }).focus();
    await page.keyboard.press('Enter');
    await step.getByRole('button', { name: 'Open it again' }).waitFor();
    await step.getByRole('alert').waitFor();
    assert.match(await step.ariaSnapshot(), /- alert: Sign-in didn't finish\. Try again\./, `${where}: the reason is an alert`);
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Log in', `${where}: focus is back on Log in`);
    await page.screenshot({ path: `${out}/sign-in-failed-${where.replace(' ', '-')}.png` });
    const moved = await page.evaluate(async () => {
      const { render } = await import('/src/app.ts');
      const said = document.querySelector('.signin [role="alert"]');
      const seen = { redraws: 0, moved: 0 };
      const watch = new MutationObserver((records) => {
        seen.redraws++;
        for (const r of records) for (const n of [...r.addedNodes, ...r.removedNodes]) if (n.contains(said)) seen.moved++;
      });
      watch.observe(document.body, { childList: true, subtree: true });
      for (let i = 0; i < 3; i++) {
        render();
        await new Promise((r) => setTimeout(r, 50));
      }
      watch.disconnect();
      return seen;
    });
    assert.ok(moved.redraws > 0, `${where}: the window was drawn again`);
    assert.equal(moved.moved, 0, `${where}: a redraw leaves the alert where it is`);
    await page.keyboard.press('Escape');
    await step.waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), where === 'window' ? 'Sign up or log in' : 'Join', `${where}: closing gives focus back to the button that opened the step`);
    await context.close();
  }

  // While yoke.is makes no links: the copy works as ever, and pressing Make a secret link says why
  // there is none, over the same copied text, signed in and after a sign-in.
  for (const [who, query] of [['signed-in', '&signedin=1'], ['signed-out', '']]) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const page = await context.newPage();
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent=1&update=none&loglinks=off${query}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.keyboard.press('Meta+k');
    await page.getByRole('combobox', { name: 'Search commands' }).fill('copy logs');
    await page.getByRole('option', { name: /Copy logs/ }).waitFor();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Copy logs' });
    await dialog.locator('button.copy-logs-copy:not(:disabled)').click();
    await dialog.getByRole('status').filter({ hasText: 'Your Yoke logs have been copied to your clipboard.' }).waitFor();
    const shown = await dialog.locator('pre.copy-logs-text').textContent();
    await dialog.locator('button.copy-logs-make-link').click();
    if (who === 'signed-out') await page.getByRole('dialog', { name: 'Sign up or log in' }).getByRole('button', { name: 'Log in' }).click();
    await dialog.getByRole('alert').filter({ hasText: "yoke.is isn't making log links right now. You can still paste the copied logs." }).waitFor();
    assert.equal(await dialog.locator('li.copy-logs-link').count(), 0, `${who}: no link is listed`);
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), shown, `${who}: the copy is still on the clipboard`);
    await dialog.screenshot({ path: `${out}/copy-logs-off-${who}.png` });
    // By keyboard: focus is still on Make a secret link, so Enter tries again, and holding it does no more.
    const refused = dialog.getByRole('alert');
    await dialog.locator('button.copy-logs-make-link').focus();
    await page.keyboard.down('Enter');
    for (let i = 0; i < 20; i++) await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    await refused.waitFor({ state: 'detached' });
    await refused.waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('copy-logs-make-link')), true, `${who}: focus stays on Make a secret link`);
    await dialog.getByRole('button', { name: 'Copy again' }).click();
    await dialog.getByRole('status').filter({ hasText: 'Your Yoke logs have been copied to your clipboard.' }).waitFor();
    await context.close();
  }
  console.log('ok: Copy logs shows the cleaned log, copies exactly it on one press and keeps Tab inside, wide and narrow', { out });
} finally {
  await browser.close();
}
