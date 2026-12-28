// Headless check of Library pills in the mock: an item added to the chat is sent as a pill
// that opens it in the Library; a copied reference in a memory shows the same pill; a
// removed item's pill says so.
//   python3 scripts/check-ui.py -- node dev/libraryPills.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?library=demo`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const side = page.locator('nav.side');
  const openLibrary = () => side.getByRole('button', { name: 'Library', exact: true }).click();
  await openLibrary();
  const card = page.locator('main.library .lib-item', { hasText: 'Launch checklist' });
  await card.waitFor();
  const id = await card.getAttribute('data-item');
  assert.match(id, /^[0-9A-HJKMNP-TV-Z]{26}$/);
  await page.screenshot({ path: `${out}/1-library-actions.png` });

  // Add to chat: the reference goes in the draft, and the sent message shows it as a pill.
  await card.getByRole('button', { name: 'Add Launch checklist to the chat' }).click();
  const box = page.locator('.vc-box .vc-text');
  await box.waitFor();
  assert.equal(await box.evaluate((el) => el.value), `lib-${id} `);
  await box.press('End');
  await box.type('please review this');
  await box.press('Enter');
  const pill = page.locator('.msg .lib-pill', { hasText: 'Launch checklist' }).last();
  await pill.waitFor();
  await page.screenshot({ path: `${out}/2-chat-pill.png` });

  // Clicking the pill opens the item, highlighted, in the Library.
  await pill.click();
  await page.locator('main.library .lib-item.lib-focus', { hasText: 'Launch checklist' }).waitFor();
  assert.equal(await page.locator('main.library .lib-item.lib-focus').count(), 1);
  await page.screenshot({ path: `${out}/3-opened-in-library.png` });

  // Copy reference puts the same reference on the clipboard, for a memory.
  const shot = page.locator('main.library .lib-item', { hasText: 'Onboarding screen.png' });
  const shotId = await shot.getAttribute('data-item');
  await shot.getByRole('button', { name: /^Copy a reference to Onboarding screen\.png/ }).click();
  await page.getByRole('status').filter({ hasText: 'Copied a reference to Onboarding screen.png' }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), `lib-${shotId}`);

  // A memory holding the reference shows the item's title and a pill that opens it.
  await side.getByRole('button', { name: 'Memory', exact: true }).click();
  const row = page.locator('.mem-row.saved').first();
  await row.waitFor();
  await row.getByRole('button', { name: /^Edit mem:/ }).click();
  const text = page.locator('.mem-edit.on textarea');
  await text.fill(`Use lib-${shotId} as the first screen.`);
  await page.locator('.mem-edit.on').getByRole('button', { name: 'Save', exact: true }).click();
  const memPill = page.locator('.mem-row.saved .mem-libs .lib-pill', { hasText: 'Onboarding screen.png' });
  await memPill.waitFor();
  assert.ok((await page.locator('.mem-row.saved .mem-text').first().textContent()).includes('Use Onboarding screen.png as the first screen.'));
  // The memory's detail beside the map shows the pill in its text.
  await page.locator('.mem-detail-text .lib-pill', { hasText: 'Onboarding screen.png' }).waitFor();
  await page.screenshot({ path: `${out}/4-memory-pill.png` });
  await memPill.click();
  await page.locator('main.library .lib-item.lib-focus', { hasText: 'Onboarding screen.png' }).waitFor();

  // Removed: the pill in the chat says so and opens nothing.
  await page.locator('main.library .lib-item', { hasText: 'Launch checklist' }).getByRole('button', { name: 'Remove Launch checklist' }).click();
  await page.getByRole('status').filter({ hasText: 'Removed Launch checklist.' }).waitFor();
  await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
  const gone = page.locator('.msg .lib-pill.gone').last();
  await gone.waitFor();
  assert.equal((await gone.textContent()).trim(), 'Not in this Library');
  assert.equal(await gone.evaluate((el) => el.tagName), 'SPAN');
  await page.screenshot({ path: `${out}/5-removed-pill.png` });

  // An item added after the list was read (another device, the core) isn't called removed:
  // the pill reads the list again and finds it.
  const added = await page.evaluate(async () => {
    const app = await import('/src/app.ts');
    return (await app.call('library_add', { id: app.state.selected, item: { kind: 'text', title: 'Added elsewhere', text: 'hello' } })).id;
  });
  // Not even for a moment while the list is read again.
  await page.evaluate((id) => {
    window.__goneSeen = 0;
    new MutationObserver(() => { if (document.querySelector(`.lib-pill.gone[data-library-item="${id}"]`)) window.__goneSeen++; }).observe(document.body, { subtree: true, childList: true });
  }, added);
  await box.fill(`see lib-${added}`);
  await box.press('Enter');
  await page.locator('.msg .lib-pill', { hasText: 'Added elsewhere' }).waitFor();
  assert.equal(await page.evaluate(() => window.__goneSeen), 0);

  // Only the card's head starts a drag, so preview controls keep the pointer.
  await openLibrary();
  await page.locator('main.library .lib-item').first().waitFor();
  assert.equal(await page.locator('main.library .lib-item[draggable]').count(), 0);
  assert.ok(await page.locator('main.library .lib-item-head[draggable=true]').count() > 0);
  const dragged = await page.locator('main.library .lib-item-head').first().evaluate((el) => {
    const data = new DataTransfer();
    el.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: data }));
    return { ref: data.getData('text/plain'), id: el.closest('.lib-item').dataset.item };
  });
  assert.equal(dragged.ref, `lib-${dragged.id}`);

  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
