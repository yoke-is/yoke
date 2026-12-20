// Add agents opens on where agents run: "On this Mac" goes to the list, "+ Add a worker Mac" to
// Settings → Macs with the worker setup open. Run with scripts/check-ui.py.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.env.SHOT_DIR ?? '.';
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  await page.goto(process.env.YOKE_MOCK_URL);
  await page.locator('html[data-mock-ready]').waitFor();

  await page.locator('.bar-act', { hasText: 'Add agents' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add agents' });
  const where = dialog.getByRole('group', { name: 'Where agents run' });
  await where.waitFor();
  assert.equal(await dialog.locator('.add-agent').isVisible(), false, 'the list waits for On this Mac');
  const boxes = await where.locator('button').evaluateAll((bs) => bs.map((b) => [b.querySelector('.label').textContent, getComputedStyle(b).borderStyle]));
  console.log('boxes:', JSON.stringify(boxes));
  assert.deepEqual(boxes.map((b) => b[0]), ['On this Mac', '+ Add a worker Mac']);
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
  await page.keyboard.press('Escape');

  await page.locator('.bar-act', { hasText: 'Add agents' }).click();
  await dialog.getByRole('button', { name: /Add a worker Mac/ }).click();
  await dialog.waitFor({ state: 'detached' });
  const setup = page.locator('section.worker-setup');
  await setup.waitFor({ state: 'visible' });
  console.log('worker setup visible in Settings:', await setup.isVisible());
  await page.locator('.macs-section').screenshot({ path: `${out}/add-worker-mac-settings.png` });
} finally {
  await browser.close();
}
