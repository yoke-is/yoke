// python3 scripts/check-ui.py -- node dev/newChat.check.mjs OUT_DIR
// Groups: made under Threads with a name and people, and offered by @. New chat, above Threads:
// a page with a To field: writes to a group, to one person under what they said before, and to two
// people in one direct message. In a narrow window too.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Use check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const mockUrl = new URL(process.env.YOKE_MOCK_URL);
mockUrl.search = 'signedin=1&silent=1&update=none&relay=up&members=3&dms';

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
    const compose = nav.getByRole('button', { name: 'New chat' });
    await compose.waitFor({ timeout: 15_000 });
    // Read in one go: the chat redraws now and then.
    const at = await page.evaluate(() => ['.new-chat', '.threads-row', '.group-list'].map((s) => {
      const r = document.querySelector(`nav.channels ${s}`).getBoundingClientRect();
      return { top: r.top, right: r.right, left: r.left };
    }));
    assert.ok(at[0].top < at[1].top && at[1].top < at[2].top, `${name}: New chat, Threads, Groups in order`);
    assert.ok(Math.abs(at[0].right - at[1].right) <= 1 && at[0].left > at[1].left, `${name}: New chat is at the right`);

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
    await chat.getByText('Starts one conversation with all of them. Only you and they can see it, and no agent does.').waitFor();
    await chat.getByRole('textbox', { name: 'Name the conversation' }).fill('Lunch');
    await fits('to two people');
    await shot('to-people');
    await send.click();
    await chat.waitFor({ state: 'detached' });
    const panel = page.locator('.dm-panel');
    await panel.getByRole('heading', { name: 'Lunch' }).waitFor();
    await panel.locator('.dm-line.mine', { hasText: 'Lunch at noon?' }).getByText('Delivered', { exact: true }).waitFor();
    assert.equal(await page.locator('.msg', { hasText: 'Lunch at noon?' }).count(), 0, `${name}: it isn't in the chat agents read`);
    await nav.locator('.dm-row', { hasText: 'Lunch' }).waitFor();
    await shot('people-sent');

    // The same two again, in another order: what was said shows, and the next goes there too.
    await compose.click();
    for (const who of ['priya', 'sam']) {
      await page.keyboard.type(who);
      await page.keyboard.press('Enter');
    }
    await chat.getByText('Goes in the conversation you already have with them.').waitFor();
    await chat.locator('.dm-line', { hasText: 'Lunch at noon?' }).waitFor();
    await message.fill('ANSWER: or one?');
    await fits('to two people again');
    await shot('to-people-again');
    await send.click();
    await panel.locator('.dm-line:not(.mine)', { hasText: 'Works for me too.' }).waitFor();
    assert.equal(await nav.locator('.dm-row', { hasText: 'Lunch' }).count(), 1, `${name}: one conversation`);
    await shot('people-answered');
    assert.deepEqual(errors, [], `${name}: page errors`);
    await page.close();
  }
  console.log('ok: a group is made, mentioned and written to, and New chat writes to it, to one person and to two in one conversation');
} finally {
  await browser.close();
}
