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
  await dialog.locator('.aliases .alias').nth(1).waitFor();
  await page.keyboard.press('Escape');

  await page.waitForFunction(() => document.querySelectorAll('aside.panel .plow-group .plow-chat').length === 2);
  const after = await names();
  console.log('after adding a chat:', JSON.stringify(after));
  assert.equal(after.length, 2);
  assert.ok(after.includes('@grok') && after.every((n) => n.startsWith('@')));
  await group.scrollIntoViewIfNeeded();
  await page.locator('aside.panel').screenshot({ path: `${out}/agent-panel-plow-chats.png` });
} finally {
  await browser.close();
}
