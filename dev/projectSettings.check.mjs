// Headless check of Project settings: no channel has a details box over its messages, the project menu
// opens them for the host and an invited person, keys reach them and get focus back, nothing spills in
// a narrow window, and the Inbox's row for tasks that aren't set up opens them. Chromium and WebKit,
// light and dark, 1280 and 390 px wide.
//   python3 scripts/check-ui.py --timeout 400 --base origin/main -- node dev/projectSettings.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { openProjectSettings } from './projectMenu.mjs';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch({ headless: true });
  try {
    for (const colorScheme of ['light', 'dark']) for (const width of [1280, 390]) {
      const at = `${engine.name()}-${colorScheme}-${width}`;
      const errors = [];
      const open = async (query) => {
        const page = await (await browser.newContext({ viewport: { width, height: 860 }, colorScheme })).newPage();
        page.on('pageerror', (e) => errors.push(e.message));
        await page.goto(`${process.env.YOKE_MOCK_URL}?update=none&${query}`);
        await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
        await page.locator('main.chat .thread .col').waitFor();
        await page.waitForTimeout(500);
        return page;
      };
      const shot = (page, name) => page.screenshot({ path: `${out}/${tag}-${name}-${at}.png` });
      const noBox = async (page, where) => assert.equal(await page.locator('main.chat .facts').count(), 0, `${at}: no details box in ${where}`);
      const settings = async (page) => {
        const dialog = await openProjectSettings(page);
        assert.ok(await dialog.evaluate((d) => d.scrollWidth <= d.clientWidth && d.getBoundingClientRect().right <= innerWidth && d.getBoundingClientRect().left >= 0), `${at}: the dialog fits`);
        return dialog;
      };
      const terms = (dialog) => dialog.locator('.facts > dt').allTextContents();

      const host = await open('demochannels&members=3&relay=up');
      await shot(host, 'general');
      if (tag === 'after') await noBox(host, 'General');
      for (const id of await host.evaluate(async () => {
        const { channelsOf } = await import('/src/components/channelsPanel.ts');
        const { state } = await import('/src/app.ts');
        return channelsOf(state.selected).channels.map((c) => c.id);
      })) {
        await host.evaluate(async (id) => {
          const { state } = await import('/src/app.ts');
          (await import('/src/components/channelsPanel.ts')).choose(state.selected, id);
        }, id);
        await host.waitForTimeout(300);
        await shot(host, `channel-${id}`);
        if (tag === 'after') await noBox(host, id);
      }
      if (tag === 'after') {
        let dialog = await settings(host);
        assert.deepEqual(await terms(dialog), ['Concierge', 'Folder', 'Project ID', 'Environment', 'Local web', 'Tasks', 'Jobs', 'Audit log', 'Accountable']);
        await dialog.locator('.project-accountable select').waitFor();
        await shot(host, 'settings-host');
        // A redraw leaves the list being used alone.
        await dialog.locator('.project-accountable select').focus();
        await host.evaluate(async () => (await import('/src/app.ts')).render());
        assert.ok(await dialog.locator('.project-accountable select').evaluate((el) => el === document.activeElement), `${at}: a redraw keeps focus`);
        await dialog.getByRole('button', { name: 'Open the audit log' }).press('Enter');
        await host.locator('.dialog .audit-log').waitFor();
        await host.keyboard.press('Escape');
        await host.locator('.dialog').waitFor({ state: 'detached' });
        assert.ok(await host.evaluate(() => document.activeElement?.matches('.project-switch')), `${at}: focus goes back to the project menu's button`);
        await host.keyboard.press('ControlOrMeta+k');
        await host.getByRole('combobox').fill('project settings');
        await host.keyboard.press('Enter');
        dialog = host.getByRole('dialog', { name: /^Project settings for / });
        await dialog.waitFor();
        await host.keyboard.press('Escape');
        // From Yoke's own Settings, which hold dialogs back, it opens at once and not later.
        await host.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'settings' }));
        await host.locator('.settings-layout').waitFor();
        dialog = await settings(host);
        assert.equal(await host.locator('.settings-layout').count(), 0, `${at}: Settings close first`);
        await host.keyboard.press('Escape');
        await dialog.waitFor({ state: 'detached' });
        assert.ok(await host.evaluate(() => document.activeElement?.matches('.project-switch')), `${at}: focus goes back to the menu's button from Settings too`);
      }

      const warned = await open('beads=none&calm');
      await shot(warned, 'not-set-up');
      await warned.locator('nav.side button.add', { hasText: 'Inbox' }).click();
      await warned.locator('main.inbox').waitFor();
      if (tag === 'after') {
        const row = warned.locator('.inbox-item', { hasText: "Its tasks aren't set up yet." }).first();
        await row.waitFor();
        await shot(warned, 'inbox');
        await row.click();
        await warned.getByRole('dialog', { name: /^Project settings for / }).getByRole('button', { name: 'Run bd init' }).waitFor();
        await shot(warned, 'settings-not-set-up');
        await warned.keyboard.press('Escape');
        await warned.locator('.dialog').waitFor({ state: 'detached' });
        assert.ok(await warned.evaluate(() => document.activeElement?.matches('.project-switch')), `${at}: focus goes to the project menu's button, as the row is gone`);
      } else await shot(warned, 'inbox');

      const guest = await open('mode=guest&relay=up&access=viewer');
      await shot(guest, 'guest');
      if (tag === 'after') {
        await noBox(guest, "an invited person's chat");
        const dialog = await settings(guest);
        await dialog.locator('.project-accountable').waitFor();
        assert.deepEqual(await terms(dialog), ['You', 'Accountable', 'Jobs', 'Project']);
        await shot(guest, 'settings-guest');
        await dialog.getByRole('button', { name: 'Leave project…' }).click();
        await dialog.getByRole('button', { name: 'Stay' }).click();
        await dialog.getByRole('button', { name: 'See jobs' }).click();
        await guest.locator('.dialog .facts').waitFor({ state: 'detached' });
      }
      assert.deepEqual(errors, [], at);
      for (const c of browser.contexts()) await c.close();
      console.log(`${at}: ok`);
    }
  } finally {
    await browser.close();
  }
}
