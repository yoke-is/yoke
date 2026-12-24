// Headless check of a guest's Library in the mock: a Viewer opens items and adds nothing; a
// Collaborator adds under their own name and can't edit or remove; a Team lead edits and removes
// only what neither an Owner nor the host added; an Owner edits and removes.
//   python3 scripts/check-ui.py -- node dev/libraryGuest.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const access of ['viewer', 'collaborator', 'lead', 'owner']) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?library=demo&mode=guest&access=${access}&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('nav.side').getByRole('button', { name: 'Library', exact: true }).click();
    const items = page.locator('main.library .lib-item');
    await items.first().waitFor();
    assert.equal(await items.count(), 5);
    const owner = access === 'owner';
    assert.equal(await page.locator('main.library [aria-label^="Remove"]').count(), owner ? 5 : 0, 'only Admins remove');
    assert.equal(await page.locator('main.library [aria-label^="Edit"]').count(), owner ? 5 : 0, 'only Admins edit');
    await page.getByRole('button', { name: 'Expanded', exact: true }).click();
    await page.locator('.lib-preview.image img').waitFor();
    if (access === 'viewer') {
      assert.equal(await page.locator('.lib-adders').count(), 0, 'a Viewer adds nothing');
      assert.equal(await page.locator('.lib-guest').textContent(), "Kept on the project owner's Mac.");
      await page.screenshot({ path: `${out}/guest-viewer.png` });
    } else if (owner) {
      await page.getByRole('button', { name: 'Edit Launch checklist' }).click();
      const words = page.locator('.lib-editor textarea[aria-label="Words"]');
      await page.waitForFunction(() => { const t = document.querySelector('.lib-editor textarea'); return t && !t.disabled && t.value.length > 0; });
      await page.locator('.lib-editor input[aria-label="Title"]').fill('Launch checklist v2');
      await words.fill('1. Ship the Library to guests\n2. Admins edit and remove');
      await page.screenshot({ path: `${out}/guest-owner-editing.png` });
      await page.locator('.lib-editor').getByRole('button', { name: 'Save' }).click();
      await page.locator('.lib-status', { hasText: 'Changed Launch checklist.' }).waitFor();
      await page.locator('.lib-item', { hasText: 'Launch checklist v2' }).locator('pre', { hasText: 'Admins edit and remove' }).waitFor();
      await page.screenshot({ path: `${out}/guest-owner-edited.png` });
      await page.locator('.lib-status', { hasText: 'Changed Launch checklist.' }).getByRole('button', { name: 'Undo' }).click();
      await page.locator('.lib-item', { hasText: 'Launch checklist' }).locator('pre', { hasText: 'Freeze the release branch' }).waitFor();
      await page.getByRole('button', { name: 'Remove yoke.is' }).click();
      await page.locator('.lib-status', { hasText: 'Removed yoke.is.' }).getByRole('button', { name: 'Undo' }).click();
      await page.locator('.lib-item', { hasText: 'yoke.is' }).waitFor();
    } else if (access === 'lead') {
      assert.equal(await page.locator('.lib-guest').textContent(), "Kept on the project owner's Mac. What you add is saved there under your name; as a Team lead you can also edit and remove what neither an Admin nor the owner added.");
      await page.getByRole('button', { name: 'Paste content' }).click();
      await page.getByLabel('Title').fill('Sam’s agenda');
      await page.getByLabel('Content to add').fill('Walk the team through the launch plan.');
      await page.getByRole('button', { name: 'Add to Library' }).click();
      await page.locator('.lib-item', { hasText: 'Sam’s agenda' }).waitFor();
      // Theirs alone gets Edit and Remove: the host added the other five.
      assert.deepEqual(await page.locator('main.library [aria-label^="Edit"]').evaluateAll((b) => b.map((x) => x.getAttribute('aria-label'))), ['Edit Sam’s agenda']);
      assert.deepEqual(await page.locator('main.library [aria-label^="Remove"]').evaluateAll((b) => b.map((x) => x.getAttribute('aria-label'))), ['Remove Sam’s agenda']);
      await page.screenshot({ path: `${out}/guest-lead.png` });
      await page.getByRole('button', { name: 'Edit Sam’s agenda' }).click();
      await page.waitForFunction(() => { const t = document.querySelector('.lib-editor textarea'); return t && !t.disabled && t.value.length > 0; });
      await page.locator('.lib-editor input[aria-label="Title"]').fill('Launch agenda');
      await page.locator('.lib-editor').getByRole('button', { name: 'Save' }).click();
      await page.locator('.lib-status', { hasText: 'Changed Sam’s agenda.' }).waitFor();
      await page.locator('.lib-item', { hasText: 'Launch agenda' }).waitFor();
      await page.screenshot({ path: `${out}/guest-lead-renamed.png` });
      await page.getByRole('button', { name: 'Remove Launch agenda' }).click();
      await page.locator('.lib-status', { hasText: 'Removed Launch agenda.' }).getByRole('button', { name: 'Undo' }).click();
      await page.locator('.lib-item', { hasText: 'Launch agenda' }).waitFor();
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
