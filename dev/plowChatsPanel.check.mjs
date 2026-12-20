// A Plow chat added in Add agents shows in the agent panel, under Plow chats, by its @name.
// Run with scripts/check-ui.py (SHOT_DIR for the shots).
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.env.SHOT_DIR ?? '.';
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  // ?grok seeds one added Plow chat, @grok.
  await page.goto(`${process.env.YOKE_MOCK_URL}?grok`);
  await page.locator('html[data-mock-ready]').waitFor();

  const group = page.locator('aside.panel .plow-group');
  const names = () => group.locator('.plow-chat .name').allTextContents();
  await group.waitFor();
  console.log('before:', JSON.stringify(await names()));
  assert.deepEqual(await names(), ['@grok']);

  await page.locator('.bar-act', { hasText: 'Add agents' }).click();
  const dialog = page.getByRole('dialog').first();
  await dialog.getByRole('button', { name: /On this Mac/ }).click();
  await dialog.locator('.type-tile.type-plow').click();
  const pick = dialog.locator('.chat-picks .pick:not(.added)').first();
  await pick.waitFor();
  await pick.click();
  // The alias it was added as, read from the dialog's own note.
  const said = dialog.locator('.bots .notice[role="status"]');
  await said.waitFor();
  const added = (await said.textContent()).match(/^Added (@[\w-]+)/)?.[1];
  assert.ok(added, `an @name in: ${await said.textContent()}`);
  await page.keyboard.press('Escape');

  await page.waitForFunction((n) => [...document.querySelectorAll('aside.panel .plow-group .plow-chat .name')].some((e) => e.textContent === n), added);
  const after = await names();
  console.log('added:', added, 'panel after:', JSON.stringify(after));
  assert.deepEqual(after, [added, '@grok'].sort());
  await group.scrollIntoViewIfNeeded();
  await page.locator('aside.panel').screenshot({ path: `${out}/agent-panel-plow-chats.png` });
} finally {
  await browser.close();
}
