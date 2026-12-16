// Headless check of a guest's Library in the mock: a Viewer opens items and adds nothing; a
// Collaborator adds under their own name and can't edit or remove; an Owner edits and removes.
//   python3 scripts/check-ui.py -- node dev/libraryGuest.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const access of ['viewer', 'collaborator', 'owner']) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?library=demo&mode=guest&access=${access}&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('nav.side').getByRole('button', { name: 'Library', exact: true }).click();
    const items = page.locator('main.library .lib-item');
    await items.first().waitFor();
    assert.equal(await items.count(), 5);
    await page.locator('header.app-bar').screenshot({ path: `${out}/guest-${access}-bar-${process.env.SHOT_TAG ?? 'now'}.png` });
    assert.equal(await page.locator('.view-toggle button[aria-label="Build"]').getAttribute('aria-pressed'), 'false', 'Build is not selected on the Library page');
    const owner = access === 'owner';
    assert.equal(await page.locator('main.library [aria-label^="Remove"]').count(), owner ? 5 : 0, 'only Owners remove');
    assert.equal(await page.locator('main.library [aria-label^="Edit"]').count(), owner ? 5 : 0, 'only Owners edit');
    await page.getByRole('button', { name: 'Expanded', exact: true }).click();
    await page.locator('.lib-preview.image img').waitFor();
    if (access === 'viewer') {
      assert.equal(await page.locator('.lib-adders').count(), 0, 'a Viewer adds nothing');
      await page.locator('.lib-guest', { hasText: 'As a Viewer you can look at and open items.' }).waitFor();
      await page.screenshot({ path: `${out}/guest-viewer.png` });
    } else if (owner) {
      await page.getByRole('button', { name: 'Edit Launch checklist' }).click();
      const words = page.locator('.lib-editor textarea[aria-label="Words"]');
      await page.waitForFunction(() => { const t = document.querySelector('.lib-editor textarea'); return t && !t.disabled && t.value.length > 0; });
      await page.locator('.lib-editor input[aria-label="Title"]').fill('Launch checklist v2');
      await words.fill('1. Ship the Library to guests\n2. Owners edit and remove');
      await page.screenshot({ path: `${out}/guest-owner-editing.png` });
      await page.locator('.lib-editor').getByRole('button', { name: 'Save' }).click();
      await page.locator('.lib-status', { hasText: 'Changed Launch checklist.' }).waitFor();
      await page.locator('.lib-item', { hasText: 'Launch checklist v2' }).locator('pre', { hasText: 'Owners edit and remove' }).waitFor();
      await page.screenshot({ path: `${out}/guest-owner-edited.png` });
      await page.locator('.lib-status', { hasText: 'Changed Launch checklist.' }).getByRole('button', { name: 'Undo' }).click();
      await page.locator('.lib-item', { hasText: 'Launch checklist' }).locator('pre', { hasText: 'Freeze the release branch' }).waitFor();
      await page.getByRole('button', { name: 'Remove yoke.is' }).click();
      await page.locator('.lib-status', { hasText: 'Removed yoke.is.' }).getByRole('button', { name: 'Undo' }).click();
      await page.locator('.lib-item', { hasText: 'yoke.is' }).waitFor();
    } else {
      await page.getByRole('button', { name: 'Paste content' }).click();
      await page.getByLabel('Title').fill('Sam’s call notes');
      await page.getByLabel('Content to add').fill('Customer wants the Library shared with their team.');
      await page.getByRole('button', { name: 'Add to Library' }).click();
      const added = page.locator('.lib-item', { hasText: 'Sam’s call notes' });
      await added.waitFor();
      assert.match(await added.textContent(), /Sam/);
      await page.screenshot({ path: `${out}/guest-collaborator.png` });
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('guest library check: ok');
} finally {
  await browser.close();
}
