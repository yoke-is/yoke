// Headless check of a guest's Library in the mock: a Viewer opens items and adds nothing; a
// Collaborator adds under their own name; neither can remove.
//   python3 scripts/check-ui.py -- node dev/libraryGuest.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const access of ['viewer', 'collaborator']) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?library=demo&mode=guest&access=${access}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('nav.side').getByRole('button', { name: 'Library', exact: true }).click();
    const items = page.locator('main.library .lib-item');
    await items.first().waitFor();
    assert.equal(await items.count(), 5);
    assert.equal(await page.locator('main.library [aria-label^="Remove"]').count(), 0, 'guests remove nothing');
    await page.getByRole('button', { name: 'Expanded', exact: true }).click();
    await page.locator('.lib-preview.image img').waitFor();
    if (access === 'viewer') {
      assert.equal(await page.locator('.lib-adders').count(), 0, 'a Viewer adds nothing');
      await page.locator('.lib-guest', { hasText: 'As a Viewer you can look at and open items.' }).waitFor();
      await page.screenshot({ path: `${out}/guest-viewer.png` });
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
