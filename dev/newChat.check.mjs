// python3 scripts/check-ui.py -- node dev/newChat.check.mjs OUT_DIR
// New chat ends Discuss's bar, just left of the Agents panel or the button that opens it, in
// Chromium and WebKit, light and dark, down to a phone. A mouse press anywhere on it opens it, its
// right edge included, where the open Agents panel reaches unseen over the chat.
// Groups: made under Threads with a name and people, and offered by @. New chat:
// a page with a To field: writes to a group, to one person under what they said before, and to two
// people in one conversation. In a narrow window too.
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
        assert.deepEqual([b.order[0], ...b.order.slice(b.order.indexOf('new-chat'))], ['sub-seg', 'new-chat', ...(fold ? ['agents-panel-open'] : [])], `${at}: the bar's order, for the eye and the keyboard`);
        assert.ok(b.fits && b.words && b.button.left > b.tabs.right && b.button.height === b.tabs.height, `${at}: it fits, with its words (${JSON.stringify(b)})`);
        const end = b.next ? b.next.left : b.row.right;
        assert.ok(end - b.button.right >= 0 && end - b.button.right <= 24, `${at}: it is at the right end (${JSON.stringify(b)})`);

        const chat = page.getByRole('region', { name: 'New chat' });
        await compose.click();
        await chat.waitFor();
        assert.equal(await compose.getAttribute('aria-current'), 'true', `${at}: the bar marks New chat while its page shows`);
        // Back to the channel, by the Chat tab.
        const back = async () => {
          await page.locator('.build-bar').getByRole('button', { name: 'Chat', exact: true }).click();
          await chat.waitFor({ state: 'detached' });
          // Off the tab, whose name takes in its shortcut while the pointer rests there.
          await page.mouse.move(width / 2, 500);
        };
        await back();
        // Where a press at each point lands, then a real one 2px from the right edge.
        const edge = async (when) => {
          const under = await page.evaluate(() => {
            const button = document.querySelector('.new-chat'), r = button.getBoundingClientRect(), y = r.top + r.height / 2;
            const xs = []; for (let x = Math.ceil(r.left) + 1; x < r.right - 1; x++) xs.push(x);
            return { missed: xs.filter((x) => !button.contains(document.elementFromPoint(x, y))).length, x: r.right - 2, y };
          });
          assert.equal(under.missed, 0, `${at}: ${under.missed}px of New chat take no press ${when}`);
          await page.mouse.click(under.x, under.y);
          await chat.waitFor({ timeout: 3_000 }).catch(() => assert.fail(`${at}: a press near its right edge opens nothing ${when}`));
          await back();
        };
        const covered = (by, when) => compose.evaluate((b, by) => {
          const r = b.getBoundingClientRect();
          return [r.left + 2, r.right - 2].every((x) => document.elementFromPoint(x, r.top + r.height / 2)?.closest(by));
        }, by).then((is) => assert.ok(is, `${at}: New chat shows through ${when}`));
        await edge('in the chat');
        if (width !== 390) {
          await page.locator('.build-bar').getByRole('button', { name: 'Sketch' }).click();
          const sketch = page.locator('.inline-sketch');
          await sketch.locator('canvas').first().waitFor();
          // It opens over the whole window, New chat included; made small, it leaves New chat in reach.
          await covered('.inline-sketch', 'a sketch');
          await sketch.locator('.sketch-expand').click();
          await page.locator('.inline-sketch:not(.expanded)').waitFor();
          await edge('in a sketch');
          await page.locator('.build-bar').getByRole('button', { name: 'Chat', exact: true }).click();
          await page.locator('.composer-wrap.sketching').waitFor({ state: 'detached' });
          await page.evaluate(async () => {
            const [{ openChatTask }, { selectedProject }] = await Promise.all([import('/src/components/chatTaskPanel.ts'), import('/src/app.ts')]);
            openChatTask(selectedProject().id, 'yoke-7k2.4', null);
          });
          const task = page.locator('.window > .task-panel .drawer');
          await task.waitFor();
          await (fold ? edge('above a task') : covered('.task-panel', 'a task'));
          await task.locator('button[aria-label^="Close"]').first().click();
          await task.waitFor({ state: 'detached' });
          await page.locator('.thread .msg').first().hover();
          await page.locator('.thread .msg').first().getByRole('button', { name: 'Reply in thread' }).click();
          const thread = page.locator('.window > .thread-panel');
          await thread.waitFor();
          await (fold ? edge('above a thread') : covered('.thread-panel', 'a thread'));
          await page.screenshot({ path: join(output, `new-chat-thread-${engine}-${colorScheme}-${name}${tag}.png`) });
          // New chat takes an open thread's place.
          if (!fold) await thread.locator('.side-panel-close').click();
          await thread.waitFor({ state: 'detached' });
        } else {
          // The way back to Catch up leaves room for the icon alone.
          const size = await page.evaluate(() => {
            const button = document.querySelector('.new-chat');
            button.querySelector('span').style.display = 'none';
            const r = button.getBoundingClientRect();
            button.querySelector('span').style.display = '';
            return [r.width, r.height];
          });
          assert.ok(size.every((n) => n >= 44), `${at}: the icon alone is big enough for a finger (${size})`);
        }
        if (width === 760) {
          // Come from Catch up, the way back to it is in the bar as well.
          await page.evaluate(async () => (await import('/src/app.ts')).setView('catchup'));
          await page.getByRole('button', { name: '1 person waits to be let in' }).click();
          await page.locator('main.chat > .build-bar > .catch-up-back').waitFor({ state: 'attached' });
          await page.screenshot({ path: join(output, `new-chat-catch-up-${engine}-${colorScheme}-${name}${tag}.png`) });
          const c = await bar();
          assert.ok(c.fits && c.button.left > c.tabs.right, `${at}: it fits beside Catch up (${JSON.stringify(c)})`);
          await edge('beside Catch up');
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

    const chat = page.getByRole('region', { name: 'New chat' });
    const to = chat.getByRole('combobox', { name: 'To' });
    const message = chat.getByRole('textbox', { name: 'Message' });
    const send = chat.getByRole('button', { name: 'Send', exact: true });
    // On screen, in the page's own column, with nothing of it cut off or pushed below the window.
    const fits = async (what) => {
      const bad = await chat.evaluate((el) => [...el.querySelectorAll('.new-chat-to, .new-chat-name:not([hidden]), textarea, .btn')].filter((x) => {
        const r = x.getBoundingClientRect();
        const page = el.getBoundingClientRect();
        return !r.width || r.top < page.top || r.bottom > innerHeight || r.left < page.left || r.right > page.right;
      }).map((x) => x.className || x.tagName));
      assert.deepEqual(bad, [], `${name}: ${what} doesn't fit`);
    };
    await compose.click();
    assert.equal(await page.getByRole('dialog').count(), 0, `${name}: New chat is a page, not a dialog`);
    await page.keyboard.type('eng');
    await chat.getByRole('option', { name: 'Engineering' }).waitFor();
    await shot('typing');
    await page.keyboard.press('Enter');
    await message.fill('Hi @engineering, standup moves to 10');
    await fits('to a group');
    await shot('to-group');
    await send.click();
    await chat.waitFor({ state: 'detached' });
    await page.locator('.msg .mention', { hasText: '@engineering' }).first().waitFor();
    await shot('group-sent');

    const unread = nav.locator('.dm-row', { hasText: 'Sam Ortiz' }).getByLabel(/unread/);
    await unread.waitFor({ timeout: 3000 });
    await compose.click();
    await page.keyboard.type('sam');
    await page.keyboard.press('Enter');
    await chat.getByText('can you look at the onboarding copy?').waitFor();
    await fits('to one person');
    await shot('to-person');
    // What it shows counts as read, as in the conversation itself.
    await unread.waitFor({ state: 'detached', timeout: 3000 });
    // The app draws again every few seconds: what is typed, and the caret, stay.
    await page.keyboard.type('pr');
    await page.waitForTimeout(6000);
    assert.equal(await to.inputValue(), 'pr', `${name}: a redraw lost what was typed`);
    await page.keyboard.type('i');
    await page.keyboard.press('Enter');
    assert.deepEqual(await chat.locator('.new-chat-tag').evaluateAll((all) => all.map((t) => t.lastChild.previousSibling.textContent)), ['Sam Ortiz', 'Priya Nair']);
    await message.fill('Lunch at noon?');
    await chat.getByText('the group you already have with them').waitFor();
    await chat.getByRole('textbox', { name: 'Name the conversation' }).fill('Lunch');
    await chat.getByText('Starts a group with them.').waitFor();
    await fits('to two people');
    await shot('to-people');
    await send.click();
    await chat.waitFor({ state: 'detached' });
    await nav.locator('.group-list .channel-row.current', { hasText: 'Lunch' }).waitFor();
    await page.locator('.msg', { hasText: 'Lunch at noon?' }).first().waitFor();
    await shot('people-sent');
    assert.deepEqual(errors, [], `${name}: page errors`);
    await page.close();
  }
  console.log('ok: a group is made, mentioned and written to, and New chat writes to it, to one person and to two in one conversation');
} finally {
  await browser.close();
}
