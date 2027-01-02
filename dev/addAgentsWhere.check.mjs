// Add agents opens on where agents run: "On this Mac" goes to the list, in two parts (Connect AI
// providers, Connect existing agents), and "+ Add another Mac" to Settings → Macs with the worker
// setup open. A Plow chat added there says where it went and its @name. Run with scripts/check-ui.py.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.env.SHOT_DIR ?? '.';
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  await page.goto(process.env.YOKE_MOCK_URL);
  await page.locator('html[data-mock-ready]').waitFor();

  await page.locator('.panel-add-agent').click();
  const dialog = page.getByRole('dialog', { name: 'Connect your Claude Code or Codex subscription' });
  const where = dialog.getByRole('group', { name: 'Where agents run' });
  await where.waitFor();
  assert.equal(await dialog.locator('.add-agent').isVisible(), false, 'the list waits for On this Mac');
  const boxes = await where.locator('button').evaluateAll((bs) => bs.map((b) => [b.querySelector('.label').textContent, getComputedStyle(b).borderStyle]));
  console.log('boxes:', JSON.stringify(boxes));
  assert.deepEqual(boxes.map((b) => b[0]), ['On this Mac', '+ Add another Mac']);
  assert.equal(boxes[1][1], 'dashed');
  const [a, b] = await where.locator('button').evaluateAll((bs) => bs.map((x) => x.getBoundingClientRect().top));
  assert.equal(a, b, 'side by side');
  await dialog.screenshot({ path: `${out}/add-agents-where.png` });

  await where.getByRole('button', { name: /On this Mac/ }).click();
  await dialog.locator('.agent-types .type-tile').first().waitFor();
  assert.equal(await where.isVisible(), false);
  const focus = await page.evaluate(() => document.activeElement?.closest('.type-tile')?.textContent ?? '');
  console.log('focus after On this Mac:', focus);
  assert.match(focus, /Claude/);
  await dialog.screenshot({ path: `${out}/add-agents-this-mac.png` });
  const parts = await dialog.locator('.add-agent > section > h3').allTextContents();
  console.log('parts:', JSON.stringify(parts));
  assert.deepEqual(parts, ['Connect AI providers', 'Connect existing agents']);
  assert.equal(await dialog.locator('h2').textContent(), 'Connect your Claude Code or Codex subscription');
  for (const gone of ['About', 'Advanced']) assert.equal(await dialog.getByText(gone, { exact: true }).count(), 0, `no ${gone}`);

  await dialog.locator('details.plow-chats > summary').click();
  const pick = dialog.locator('.chat-picks .pick:not(.added)').first();
  await pick.waitFor();
  await pick.click();
  const said = dialog.locator('.aliases + .notice[role="status"]');
  await said.waitFor();
  console.log('after Add:', await said.textContent());
  assert.match(await said.textContent(), /^Added @\S+, listed under Added\. Type @\S+ in any chat to message it/);
  await said.scrollIntoViewIfNeeded();
  await dialog.screenshot({ path: `${out}/add-agents-plow-chat-added.png` });
  await page.keyboard.press('Escape');

  await page.locator('.panel-add-agent').click();
  await dialog.getByRole('button', { name: /Add another Mac/ }).click();
  await dialog.waitFor({ state: 'detached' });
  const setup = page.locator('section.worker-setup');
  await setup.waitFor({ state: 'visible' });
  console.log('worker setup visible in Settings:', await setup.isVisible());
  // It lands on the part of Settings that holds the setup, whose title is smaller than the part's.
  await page.waitForFunction(() => document.querySelector('.macs-section').contains(document.activeElement));
  const top = await page.locator('.macs-section').evaluate((el) => el.getBoundingClientRect().top);
  assert.ok(top >= 0 && top < 160, `the part is at the top: ${top}`);
  const size = (selector) => page.locator(selector).evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  const sizes = [await size('.settings-macs > h2'), await size('.macs-section > h3'), await size('.worker-setup > h4')];
  console.log('heading sizes:', sizes.join(', '));
  assert.ok(sizes[0] > sizes[1] && sizes[1] > sizes[2], 'each heading is smaller than the one it is under');
  await page.locator('.macs-section').screenshot({ path: `${out}/add-worker-mac-settings.png` });
} finally {
  await browser.close();
}
