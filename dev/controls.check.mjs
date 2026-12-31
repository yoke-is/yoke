// Headless check of the keyboard behaviour shared by menus, windows, popovers and tabs, against the
// WAI-ARIA patterns in docs/accessible-controls.md. Each control is opened from the keyboard.
//   python3 scripts/check-ui.py [--base origin/main] -- node dev/controls.check.mjs OUT_DIR [chromium|webkit] [PART]
// PART is tab, focus, menus, popover or tabs; all five by default.
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const kind = process.argv[3] ?? 'chromium';
const only = process.argv[4];
const BASE = 'relay=up&signedin=1&silent=1&update=none';
const enter = (sel) => async (p) => { await p.locator(sel).first().focus(); await p.keyboard.press('Enter'); };
const MESSAGE = '.composer-wrap .vc-text';
const INBOX_ITEM = "section[aria-label='Needs you'] .inbox-item";
const palette = (words) => async (p) => {
  await p.locator(MESSAGE).first().focus();
  await p.keyboard.press('Meta+k');
  await p.getByRole('combobox', { name: 'Search commands' }).fill(words);
  await p.getByRole('option', { name: new RegExp(words, 'i') }).first().waitFor();
  await p.keyboard.press('Enter');
};
const accountItem = (name, unfold) => async (p) => {
  await enter('.side .account-row')(p);
  if (unfold) await enter('.account-menu .menu-head')(p);
  await p.getByRole('menuitem', { name }).focus();
  await p.keyboard.press('Enter');
};
const board = async (p) => {
  await p.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  await p.locator('.board-view [data-bead]').first().waitFor();
};

// src/components/controlsListed.test.ts reads these three lists.
// [name, query, how it opens, the window, where focus goes back to (null: it opened by itself)]
const windows = [
  ['invite', BASE, enter('.side button.people-invite'), '.dialog[aria-label^="Share the"]', '.side button.people-invite'],
  ['add-agents', BASE, enter('.panel-add-agent'), '.dialog[aria-label^="Add agents"]', '.panel-add-agent'],
  ['shortcuts', BASE, async (p) => { await p.locator(MESSAGE).first().focus(); await p.keyboard.press('Meta+Slash'); }, '.shortcut-sheet', MESSAGE],
  // The Update ready prompt, which has an X of its own, is up too.
  ['shortcuts-over-update', 'relay=up&signedin=1&silent=1&update=ready', async (p) => { await p.locator('.update-prompt').waitFor(); await p.locator(MESSAGE).first().focus(); await p.keyboard.press('Meta+Slash'); }, '.shortcut-sheet', MESSAGE],
  ['report', BASE, palette('Report a problem'), '.report', MESSAGE],
  ['inbox-card', 'asks&signedin=1&update=none', async (p) => {
    await p.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
    await enter(INBOX_ITEM)(p);
  }, '.inbox-card', INBOX_ITEM],
  ['edit-profile', BASE, accountItem('Edit profile'), '.edit-profile', '.side .account-row'],
  // Only a window that just joined projects has it, in place of Settings.
  ['anonymous-usage', 'mode=guest&usage=on&silent=1&update=none', async (p) => {
    await enter('.account button.account-row, .account .account-more')(p);
    await p.getByRole('menuitem', { name: 'Anonymous usage' }).focus();
    await p.keyboard.press('Enter');
  }, '.usage-dialog', '.account button.account-row, .account .account-more'],
  ['delete-account', BASE, accountItem('Delete account', true), '.account-confirm', '.side .account-row'],
  ['record-a-short', BASE, palette('Record a short'), '.short-clip', MESSAGE],
  ['link-project', `projectlinks&${BASE}`, async (p) => { await enter('.plus-button')(p); await p.keyboard.press('Enter'); }, '.link-dialog', '.plus-button'],
  ['whats-new', 'updated=1&signedin=1&silent=1', async () => {}, '.release-notes', null],
];
// [name, query, how its button is reached, the button, the menu]
const menus = [
  ['account', BASE, async (p) => { await p.waitForTimeout(1000); }, '.side .account-row', '.account-menu'],
  ['agent', 'macs&signedin&silent=1', async (p) => {
    // ⋯ shows once the row is pointed at or has focus.
    const row = p.locator('.agent:not(.remote-cook):has(.more-btn)').first();
    await row.waitFor();
    await row.locator('button:visible').first().focus();
  }, '.agent:not(.remote-cook) .more-btn', '.agent-menu'],
  ['message', `asks&${BASE}`, async () => {}, '.msg-menu > summary', '.msg-menu[open] .items'],
  ['priority', BASE, board, '.board-view .prio[role=button]', '.prio-menu'],
  ['session', BASE, async (p) => {
    await p.evaluate(async () => {
      const app = await import('/src/app.ts');
      const { connectSessionForm } = await import('/src/components/sessionMembers.ts');
      const form = connectSessionForm(app.state.projects.find((x) => x.id === app.state.selected));
      form.querySelector('input').value = 'my-terminal';
      document.body.append(form);
      form.requestSubmit();
      setTimeout(() => form.remove(), 200);
    });
    await p.locator('.session-group .more-btn').first().waitFor();
  }, '.session-group .more-btn', '.agent-menu'],
  // Which of the task's two priority pills shows depends on how wide its panel is.
  ...[2200, 1280, 400].map((width) => [`priority-in-task-${width}`, `project=yoke&${BASE}`, async (p) => {
    await p.setViewportSize({ width, height: 860 });
    await board(p);
    await p.locator('.board-view [data-bead]').first().click();
    await p.locator('.drawer .prio[role=button]:visible').first().waitFor();
  }, '.drawer .prio[role=button]:visible', '.prio-menu']),
  ['rank', `${BASE}&epics=1`, board, '.board-view .rank[role=button]', '.rank-menu'],
];
// [name, query, how at least two tabs show, the tab list]
const twoTerminals = async (p) => {
  await p.getByRole('button', { name: 'Terminal', exact: true }).first().click();
  await p.locator('.term-new').click();
};
const tabLists = [
  ['terminal', BASE, twoTerminals, '.term-tabs'],
];

const browser = await (kind === 'webkit' ? webkit : chromium).launch({ headless: true });
const failures = [];
async function scene(part, name, query, run) {
  if (only && only !== part) return;
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.setDefaultTimeout(10_000);
  try {
    await page.goto(`${process.env.YOKE_MOCK_URL}?${query}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached', timeout: 60_000 });
    await page.locator(MESSAGE).first().waitFor({ timeout: 30_000 });
    await run(page);
    assert.deepEqual(errors, []);
    console.log(`${kind} ${part} ${name}: ok`);
  } catch (e) {
    failures.push(`${part} ${name}: ${String(e.message).split('\n')[0]}`);
    console.log(`${kind} ${part} ${name}: FAILED ${String(e.message).split('\n')[0]}`);
  } finally {
    await page.screenshot({ path: `${out}/${kind}-${process.env.SHOT_TAG ?? 'after'}-${part}-${name}.png` });
    await page.close();
  }
}
const focusIn = (page, sel) => page.evaluate((s) => !!document.activeElement?.closest(s), sel);
const focusOn = (page, sel) => page.locator(sel).first().evaluate((el) => el === document.activeElement);
const redraw = (page) => page.evaluate(async () => (await import('/src/app.ts')).render());
/** Focus gets there within two seconds: a menu's opening and closing can take a task or a frame. */
async function reaches(page, test, message) {
  for (let i = 0; i < 40; i++) {
    if (await test()) return;
    await page.waitForTimeout(50);
  }
  assert.fail(message);
}

try {
  for (const [name, query, open, root, back] of windows) {
    await scene('tab', name, query, async (page) => {
      await open(page);
      await page.locator(root).waitFor();
      // Starts inside, so this part is about Tab alone.
      await page.locator(root).locator('button, input').first().focus();
      for (const key of ['Tab', 'Shift+Tab']) for (let i = 0; i < 25; i++) {
        await page.keyboard.press(key);
        assert.ok(await focusIn(page, root), `${key} left the window after ${i + 1}`);
      }
    });
    await scene('focus', name, query, async (page) => {
      await open(page);
      await page.locator(root).waitFor();
      await reaches(page, () => focusIn(page, root), 'the window opened without taking focus');
      await redraw(page);
      assert.ok(await focusIn(page, root), 'a redraw took focus out of the window');
      const close = page.locator(root).getByRole('button', { name: 'Close', exact: true }).first();
      await close.focus();
      await redraw(page);
      assert.ok(await close.evaluate((el) => el === document.activeElement), 'a redraw keeps focus on Close');
      await page.keyboard.press('Enter');
      await page.locator(root).waitFor({ state: 'detached' });
      if (back) await reaches(page, () => focusOn(page, back), `focus did not go back to ${back}`);
    });
  }

  for (const [name, query, reach, button, menu] of menus) await scene('menus', name, query, async (page) => {
    await reach(page);
    const opener = page.locator(button).first();
    await opener.waitFor({ state: 'attached' });
    await opener.focus();
    await page.keyboard.press('Enter');
    await page.locator(menu).waitFor();
    await reaches(page, () => focusIn(page, menu), 'the menu opened without taking focus');
    // Read together: an agent's menu gains and loses items while its countdown runs.
    const on = (at) => page.evaluate(([menu, at]) => {
      const items = [...document.querySelectorAll(`${menu} :is([role^="menuitem"], .menu-head)`)].filter((el) => el.checkVisibility());
      return items.length > 1 && items.at(at) === document.activeElement;
    }, [menu, at]);
    for (const [key, at] of [['End', -1], ['ArrowDown', 0], ['ArrowUp', -1], ['Home', 0], ['ArrowDown', 1]]) {
      await page.keyboard.press(key);
      assert.ok(await on(at), `${key} goes to ${at < 0 ? 'the last item' : `item ${at + 1}`}`);
    }
    if (name !== 'message') {
      await redraw(page);
      assert.ok(await on(1), 'a redraw keeps focus on the item');
    }
    await page.screenshot({ path: `${out}/${kind}-${process.env.SHOT_TAG ?? 'after'}-menu-${name}-open.png` });
    await page.keyboard.press('Escape');
    await page.locator(menu).waitFor({ state: 'detached' });
    await reaches(page, () => focusOn(page, button), 'focus did not go back to the button');
  });

  // A page's live preview is drawn on <body>, over the window or chat its card is in.
  await scene('focus', 'live-preview', 'asks&signedin=1&update=none', async (page) => {
    const url = `${new URL(process.env.YOKE_MOCK_URL).origin}/dev/live-page-fixture`;
    await page.route(url, (r) => r.fulfill({ contentType: 'text/html', body: '<input aria-label="Title">' }));
    await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
    await page.locator(INBOX_ITEM).first().click();
    await page.locator('.inbox-card').getByRole('button', { name: 'Discuss', exact: true }).click();
    const box = page.locator('.card-chat textarea');
    await box.fill('Show me the page');
    await box.press('Enter');
    await page.locator('.card-chat-line.reply').first().waitFor();
    // The mock's answer, with a page in it.
    await page.evaluate(async (text) => {
      const { chat, replaceThread } = await import('/src/chat.ts');
      for (const [id, events] of chat.threads) {
        const sent = events.find((e) => e.type === 'sent' && e.context?.includes('Yoke Inbox card discussion'));
        if (!sent) continue;
        const now = events.map((e) => (e.type === 'reply' && e.id === sent.id ? { ...e, text } : e));
        localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(now));
        replaceThread(id, now);
      }
      (await import('/src/app.ts')).render();
    }, '```preview\n' + JSON.stringify({ id: 'page', url, title: 'A page' }) + '\n```');
    await enter('.inbox-card .page-preview button.page-load')(page);
    const field = page.frameLocator('.page-live-layer iframe').getByRole('textbox', { name: 'Title' });
    await field.fill('before');
    await redraw(page);
    await page.waitForTimeout(200);
    await page.keyboard.type(' after');
    assert.equal(await field.inputValue(), 'before after', 'a redraw leaves typing in the page');
  });

  await scene('menus', 'agents-panel-width', 'macs&signedin&silent=1', async (page) => {
    await page.locator('.agent .more-btn').first().waitFor({ state: 'attached' });
    const [scroll, client] = await page.locator('.panel').first().evaluate((el) => [el.scrollWidth, el.clientWidth]);
    assert.equal(scroll, client, "a row's hidden button doesn't make the panel scroll sideways");
  });

  await scene('popover', 'here-away', BASE, async (page) => {
    const [button, root] = ['.availability-settings', '.availability-popover'];
    await enter(button)(page);
    await page.getByRole('dialog', { name: 'Here/Away settings' }).waitFor();
    await reaches(page, () => focusIn(page, root), 'the settings opened without taking focus');
    await page.locator(root).getByRole('button', { name: 'Close' }).focus();
    await redraw(page);
    assert.ok(await focusOn(page, `${root} button.link`), 'a redraw keeps focus on the button');
    await page.keyboard.press('Escape');
    await page.locator(root).waitFor({ state: 'detached' });
    await reaches(page, () => focusOn(page, button), 'focus did not go back to the button');
    await page.keyboard.press('Enter');
    await page.locator(root).waitFor();
    await page.mouse.click(640, 700);
    await page.locator(root).waitFor({ state: 'detached' });
  });

  for (const [name, query, open, list] of tabLists) await scene('tabs', name, query, async (page) => {
    await open(page);
    const tabs = page.locator(list).getByRole('tab');
    await tabs.nth(1).waitFor();
    await page.waitForTimeout(300);
    const last = (await tabs.count()) - 1;
    const shown = await tabs.evaluateAll((all) => all.findIndex((t) => t.getAttribute('aria-selected') === 'true'));
    assert.deepEqual(await tabs.evaluateAll((all) => all.flatMap((t, i) => (t.tabIndex < 0 ? [] : [i]))), [shown], 'one Tab stop, the tab shown');
    await tabs.nth(last).focus();
    const on = (i) => tabs.nth(i).evaluate((el) => el === document.activeElement);
    for (const [key, at] of [['ArrowLeft', last - 1], ['Home', 0], ['ArrowLeft', last], ['ArrowRight', 0], ['End', last], ['Home', 0]]) {
      await page.keyboard.press(key);
      assert.ok(await on(at), `${key} goes to tab ${at + 1}`);
    }
    await redraw(page);
    await page.waitForTimeout(100);
    assert.ok(await on(0), 'a redraw keeps focus on the tab');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(200);
    assert.equal(await tabs.nth(0).getAttribute('aria-selected'), 'true', 'Enter shows it');
    const panel = page.locator(`#${await tabs.nth(0).getAttribute('aria-controls')}`);
    assert.equal(await panel.getAttribute('role'), 'tabpanel');
    assert.ok(await panel.isVisible());
  });

  await scene('tabs', 'terminal-buttons', BASE, async (page) => {
    await twoTerminals(page);
    const tabs = page.locator('.term-tabs').getByRole('tab');
    await tabs.nth(1).waitFor();
    await page.waitForTimeout(300);
    // The first is shown, so closing it below shows the other.
    await tabs.nth(0).focus();
    await page.keyboard.press('Enter');
    await page.waitForTimeout(200);
    assert.equal(await tabs.nth(0).getAttribute('aria-selected'), 'true');
    await page.locator('.term-new').focus();
    await redraw(page);
    await page.waitForTimeout(100);
    assert.ok(await focusOn(page, '.term-new'), 'a redraw keeps focus on New tab');
    await page.locator('.term-tab-x').first().focus();
    await redraw(page);
    await page.waitForTimeout(100);
    assert.ok(await focusOn(page, '.term-tab-x'), 'a redraw keeps focus on Close');
    await page.keyboard.press('Enter');
    await reaches(page, () => focusIn(page, '.term-host'), 'closing a tab goes on to the shell shown next');
    const icon = '.composer-wrap button[aria-label="Terminal"]';
    for (const last of ['.term-hide', '.term-tab-x']) {
      await page.locator(last).focus();
      await page.keyboard.press('Enter');
      await page.locator('.term-drawer').waitFor({ state: 'detached' });
      await reaches(page, () => focusOn(page, icon), `${last}: focus did not go back to the Terminal button`);
      await page.keyboard.press('Enter');
      await page.locator('.term-drawer').waitFor();
      await page.waitForTimeout(300);
    }
    // Threads has no message box while none is open.
    await page.getByRole('button', { name: 'Threads', exact: true }).first().click();
    await page.locator('.threads-picks').waitFor();
    await page.locator('.term-hide').focus();
    await page.keyboard.press('Enter');
    await page.locator('.term-drawer').waitFor({ state: 'detached' });
    await reaches(page, () => focusIn(page, '.threads-picks'), 'in Threads focus goes to its filter');
  });
} finally {
  await browser.close();
}
assert.deepEqual(failures, []);
console.log(`${kind}: ok`);
