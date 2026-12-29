// Headless check, in Chromium and WebKit, that a mouse press reaches each item of a message's More menu, in
// a thread and in the main chat, and the ? in its Secret link dialog. WebKit doesn't focus a pressed button.
//   python3 scripts/check-ui.py -- node dev/msgMenuPress.check.mjs
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const check = async (browser, thread) => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  page.setDefaultTimeout(8000);
  await page.goto(`${process.env.YOKE_MOCK_URL}?personpanel&relay=up&people&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  if (thread) await page.locator('.thread .thread-bar[data-thread="01MSGPANEL1"]').click();
  const root = page.locator(thread ? '.thread-panel' : 'main.chat .thread');
  const box = page.locator(thread ? '.thread-panel .vc-text' : '.composer-wrap .vc-text').last();
  await box.fill('Never mind.');
  await box.press('Enter');
  const mine = root.locator('.msg.me', { hasText: 'Never mind.' }), theirs = root.locator('[data-msg="01MSGPANEL1"]');
  await mine.waitFor();
  await page.evaluate(() => document.addEventListener('click', (e) => { window.pressed = e.target.closest('[role="menuitem"]')?.textContent; }, true));
  const open = async (msg) => {
    await msg.hover();
    if (!(await msg.locator('.msg-menu[open]').count())) await msg.locator('.msg-menu > summary').click();
    await msg.locator('.msg-menu[open] .draft-label').waitFor({ timeout: 1500 });
    return msg.getByRole('menuitem');
  };
  // Not Playwright's focus(): in WebKit it blurs first, so the event names nowhere to go.
  for (const leave of [() => page.keyboard.press('Escape'), () => theirs.locator('.bubble').click(), () => box.evaluate((el) => el.focus())]) {
    await open(theirs);
    await leave();
    await page.waitForFunction(() => !document.querySelector('.msg-menu[open]')).catch(() => assert.fail(`still open after ${leave}`));
  }
  const press = async (msg, pick, tries = 5) => {
    let name;
    try {
      const item = pick(await open(msg));
      name = await item.textContent({ timeout: 1500 });
      await item.click({ delay: 60, timeout: 1500 });
    } catch (e) {
      // A message just sent is drawn again as its status changes, with its menu closed: open it again.
      if (!tries) throw e;
      return press(msg, pick, tries - 1);
    }
    assert.equal(await page.evaluate(() => window.pressed), name, 'the press reached another place');
    return name;
  };
  const pressed = [];
  // From the last: the first, the message's id, goes to the message.
  for (let i = (await (await open(theirs)).count()) - 1; i >= 0; i--) pressed.push(await press(theirs, (items) => items.nth(i)));
  assert.deepEqual(pressed.slice(0, 3), ['Codex', 'Grok', 'Add to Library']);
  assert.equal(pressed.length, 5);
  await page.getByText(/^Kept .+ in the Library\.$/).first().waitFor();
  await press(mine, (items) => items.filter({ hasText: 'Delete' }));
  await mine.waitFor({ state: 'detached' });
  await theirs.hover();
  await theirs.locator('.message-secret-link').click();
  await page.getByRole('combobox', { name: 'Visibility', exact: true }).selectOption('anyone');
  const why = page.locator('.hide-sensitive-why'), note = page.locator('.hide-sensitive-note');
  await why.press('Enter');
  await note.waitFor();
  await why.click({ delay: 60 });
  assert.equal(await note.isVisible(), false, 'a press on ? closes its note');
};
await Promise.all(Object.entries({ chromium, webkit }).map(async ([name, engine]) => {
  const browser = await engine.launch();
  const failed = (await Promise.allSettled([true, false].map((thread) => check(browser, thread)))).map((r) => r.reason?.message.split('\n')[0] ?? 'ok');
  console.log(`${name}: thread ${failed[0]}, main chat ${failed[1]}`);
  if (failed.some((f) => f !== 'ok')) process.exitCode = 1;
  await browser.close();
}));
