// python3 scripts/check-ui.py -- node dev/newChat.check.mjs OUT_DIR
// Groups: made under Threads with a name and people, and offered by @. New chat, above Threads:
// writes to a group, and to two people as a direct message each. In a narrow window too.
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
