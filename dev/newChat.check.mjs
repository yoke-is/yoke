// python3 scripts/check-ui.py -- node dev/newChat.check.mjs OUT_DIR
// New chat ends Discuss's bar, just left of the Agents panel or the button that opens it, in
// Chromium and WebKit, light and dark, down to a phone, and takes focus back when it closes.
// Groups: made under Threads with a name and people, and offered by @. New chat writes to a group,
// and to two people as a direct message each. In a narrow window too.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Use check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const mockUrl = new URL(process.env.YOKE_MOCK_URL);
mockUrl.search = 'signedin=1&silent=1&update=none&relay=up&members=3&dms';

const HOST = { signedin: 1, members: 3, dms: '' };
const guest = (access) => ({ mode: 'guest', access });
await Promise.all([['chromium', chromium], ['webkit', webkit]].map(async ([engine, launcher]) => {
  const browser = await launcher.launch({ headless: true });
  try {
    for (const colorScheme of ['light', 'dark']) for (const [name, width, query, fold] of [
      ['wide', 1280, HOST], ['folded', 1280, HOST, true], ['smallest', 760, HOST], ['smallest-folded', 760, { ...HOST, unreachable: '' }, true],
      ['phone', 390, guest('collaborator')], ['viewer', 390, guest('viewer')],
    ]) {
      const page = await browser.newPage({ viewport: { width, height: 820 }, deviceScaleFactor: 2, colorScheme, isMobile: width === 390, hasTouch: width === 390 });
      const at = `${engine} ${colorScheme} ${name}`;
      if (fold) await page.addInitScript(() => localStorage.setItem('yoke.panes.main', JSON.stringify({ panelCollapsed: true })));
      const url = new URL(process.env.YOKE_MOCK_URL);
      url.search = new URLSearchParams({ silent: 1, update: 'none', relay: 'up', ...query });
      await page.goto(url.href);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      await page.locator('nav.channels .threads-row').waitFor({ timeout: 15_000 });
      if (fold) await page.locator('.build-bar .agents-panel-open .agent-count').first().waitFor();
      await page.screenshot({ path: join(output, `new-chat-bar-${engine}-${colorScheme}-${name}${tag}.png`) });
      const compose = page.locator('.build-bar').getByRole('button', { name: 'New chat', exact: true });
      const offered = name === 'viewer' ? 0 : 1;
      assert.deepEqual([await compose.count(), await page.getByRole('button', { name: 'New chat', exact: true }).count()], [offered, offered], `${at}: New chat is in the bar and nowhere else, and not there for a Viewer`);
      if (name !== 'viewer') {
        const bar = () => page.evaluate(() => {
          const row = document.querySelector('.build-bar');
          const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, height: r.height }; };
          const button = row.querySelector('.new-chat');
          return { order: [...row.children].map((c) => c.classList[0]), fits: row.scrollWidth <= row.clientWidth, row: box(row), tabs: box(row.querySelector('.sub-seg')), button: box(button), next: button.nextElementSibling && box(button.nextElementSibling), words: button.querySelector('span').getBoundingClientRect().width > 0 };
        });
        const b = await bar();
        assert.deepEqual(b.order, ['sub-seg', 'new-chat', ...(fold ? ['agents-panel-open'] : [])], `${at}: the bar's order, for the eye and the keyboard`);
        assert.ok(b.fits && b.words && b.button.left > b.tabs.right && b.button.height === b.tabs.height, `${at}: it fits, with its words (${JSON.stringify(b)})`);
        const end = b.next ? b.next.left : b.row.right;
        assert.ok(end - b.button.right >= 0 && end - b.button.right <= 24, `${at}: it is at the right end (${JSON.stringify(b)})`);

        const dialog = page.getByRole('dialog', { name: 'New chat' });
        const focused = () => page.evaluate(() => document.activeElement?.className);
        // WebKit gives a clicked button no focus, so there only the keyboard has a place to go back to.
        const byKey = async () => {
          // The button on the page now: a redraw while the page loads can replace the one just found.
          await page.waitForFunction(() => { const b = document.querySelector('.new-chat'); b?.focus(); return !!b && document.activeElement === b; });
          await page.keyboard.press('Enter');
        };
        for (const open of engine === 'webkit' ? [byKey] : [byKey, () => compose.click()]) {
          await open();
          await dialog.waitFor();
          // A redraw replaces the button meanwhile.
          await page.evaluate(async () => (await import('/src/app.ts')).render());
          await page.keyboard.press('Escape');
          await dialog.waitFor({ state: 'detached' });
          assert.equal(await focused(), 'new-chat', `${at}: focus goes back to New chat`);
        }
        if (width === 760) {
          // Come from Catch up, the way back to it is in the bar as well.
          await page.evaluate(async () => (await import('/src/app.ts')).setView('catchup'));
          await page.getByRole('button', { name: '1 person waits to be let in' }).click();
          await page.locator('main.chat > .build-bar > .catch-up-back').waitFor({ state: 'attached' });
          await page.screenshot({ path: join(output, `new-chat-catch-up-${engine}-${colorScheme}-${name}${tag}.png`) });
          const c = await bar();
          assert.ok(c.fits && c.button.left > c.tabs.right, `${at}: it fits beside Catch up (${JSON.stringify(c)})`);
        }
      }
      await page.close();
    }
  } finally {
    await browser.close();
  }
}));

const browser = await chromium.launch({ headless: true });
try {
  for (const [name, viewport] of [['desktop', { width: 1280, height: 820 }], ['narrow', { width: 900, height: 820 }]]) {
    const page = await browser.newPage({ viewport, deviceScaleFactor: 2, colorScheme: 'light' });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const shot = (what) => page.screenshot({ path: join(output, `new-chat-${what}-${name}${tag}.png`) });
    await page.goto(mockUrl.href);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const nav = page.locator('nav.channels');
    const compose = page.locator('.build-bar').getByRole('button', { name: 'New chat' });
    await compose.waitFor({ timeout: 15_000 });

    await nav.getByRole('button', { name: 'New group' }).click();
    await nav.getByRole('textbox', { name: 'Group name' }).fill('Engineering');
    for (const who of ['Sam Ortiz', 'Priya Nair']) await nav.locator('.channel-pick', { hasText: who }).locator('input').check();
    await shot('group-form');
    await nav.getByRole('button', { name: 'Add', exact: true }).click();
    await nav.locator('.group-list .channel-row.current', { hasText: 'Engineering' }).waitFor();
    await shot('group-made');

    const box = page.locator('.vc-text');
    await box.click();
    await page.keyboard.type('@eng');
    await page.getByText('Everyone in Engineering').waitFor();
    await shot('group-mention');
    await page.keyboard.press('Escape');
    await box.fill('');

    const dialog = page.getByRole('dialog', { name: 'New chat' });
    await compose.click();
    await dialog.waitFor();
    await dialog.getByLabel('Engineering', { exact: true }).check();
    await dialog.getByRole('textbox', { name: 'Message' }).fill('Hi @engineering, standup moves to 10');
    // Return on a choice, or in the search, sends nothing: only the message box and Send do.
    for (const at of [dialog.getByLabel('Engineering', { exact: true }), dialog.locator('.new-chat-find')]) {
      await at.press('Enter');
      await page.waitForTimeout(200);
      assert.ok(await dialog.isVisible(), `${name}: Return there sent the message`);
    }
    await shot('to-group');
    await dialog.getByRole('button', { name: 'Send', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    await page.locator('.msg .mention', { hasText: '@engineering' }).first().waitFor();
    await shot('group-sent');

    await compose.click();
    for (const who of ['Sam Ortiz', 'Priya Nair']) await dialog.getByLabel(who, { exact: true }).check();
    await dialog.getByRole('textbox', { name: 'Message' }).fill('Lunch at noon?');
    await dialog.getByText('Each person gets their own direct message.').waitFor();
    const fits = await dialog.evaluate((d) => { const r = d.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && d.scrollWidth <= d.clientWidth; });
    assert.ok(fits, `${name}: the dialog fits the window`);
    await shot('to-people');
    await dialog.getByRole('button', { name: 'Send', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    const direct = nav.getByRole('region', { name: 'Direct messages' });
    for (const who of ['Sam Ortiz', 'Priya Nair']) await direct.getByText(who).waitFor();
    await shot('people-sent');
    assert.deepEqual(errors, [], `${name}: page errors`);
    await page.close();
  }
  console.log('ok: a group is made, mentioned and written to, and New chat reaches two people at once');
} finally {
  await browser.close();
}
