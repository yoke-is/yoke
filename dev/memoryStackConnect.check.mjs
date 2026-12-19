// Headless check of the Memory provider modals: Connect's self-hosted MemoryStack branch
// (address + key, no hosted Open button), and Manage MemoryStack (back to local, or re-key).
//   python3 scripts/check-ui.py -- node dev/memoryStackConnect.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('nav.side button.add').filter({ hasText: /^Memory$/ }).click();
  await page.locator('.board-tracker button', { hasText: 'Connect Memory Stack' }).click();
  const dialog = page.locator('dialog.project-registry');
  // The hosted branch keeps its key field and Open button; self-hosted swaps both out.
  await assert.doesNotReject(dialog.locator('input[aria-label="Memory Stack API key"]').waitFor());
  await dialog.locator('select[aria-label="Memory provider"]').selectOption('memorystack');
  const address = dialog.locator('input[aria-label="Trusted MemoryStack API address"]');
  await address.waitFor();
  assert.equal(await dialog.locator('input[aria-label="Memory Stack API key"]').isVisible(), false);
  assert.equal(await dialog.locator('button', { hasText: 'Open Memory Stack' }).isVisible(), false);
  assert.match(await dialog.innerText(), /MemoryStack user_id · /);
  await dialog.screenshot({ path: `${out}/memorystack-connect.png` });
  // An empty submit stays in the modal with the validation line and no call.
  await dialog.locator('button.primary').click();
  await dialog.locator('[role="status"]', { hasText: 'Enter your MemoryStack HTTPS address and API key.' }).waitFor();
  await address.fill('https://ms.example/api/v1');
  await dialog.locator('input[aria-label="MemoryStack API key"]').fill('fixture');
  await dialog.locator('button.primary').click();
  // The mock accepts the change; the row now manages the self-hosted provider.
  const manage = page.locator('.board-tracker button', { hasText: 'Manage MemoryStack' });
  await manage.waitFor();
  assert.match(await page.locator('.board-tracker').first().innerText(), /Saved memories in Self-hosted MemoryStack/);
  await manage.click();
  const opened = page.locator('dialog.project-registry');
  await opened.locator('button', { hasText: 'Save new address and key' }).waitFor();
  await opened.locator('button', { hasText: 'Use local memories' }).waitFor();
  assert.equal(await opened.locator('button', { hasText: 'Open Memory Stack' }).count(), 0);
  assert.match(await opened.innerText(), /MemoryStack user_id · /);
  await opened.screenshot({ path: `${out}/memorystack-manage.png` });
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
