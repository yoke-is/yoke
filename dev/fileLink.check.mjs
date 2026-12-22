// python3 scripts/check-ui.py -- node dev/fileLink.check.mjs
// A document an agent links by its path on this Mac: the host's link opens it in Yoke, one outside
// the project's folder says why it doesn't, and a guest sees its label, marked as not shared.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const shot = async (page, name) => { if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/file-link-${name}-${process.env.SHOT_TAG ?? 'after'}.png`, animations: 'disabled' }); };

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch({ headless: true });
  try {
    const open = async (query) => {
      const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
      await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none${query}`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      const role = await page.evaluate(async () => {
        const { call, state, selectedProject } = await import('/src/app.ts');
        const p = selectedProject();
        const doc = `${p.folder || '/Users/me/code/yoke'}/docs/autonomy-by-role-evaluation.md`;
        await call('chat_record', { id: p.id, event: { type: 'posted', id: 'doc', at: Date.now(), file: 'doc.md', text: `The evaluation is ready: [autonomy-by-role-evaluation.md](${doc}).\n\nMy notes: [notes](/private/tmp/notes.md). The site: [yoke.is](https://yoke.is).` } });
        return state.role;
      });
      await page.locator('.thread .file-link').first().waitFor();
      return { page, role };
    };

    const { page, role } = await open('');
    assert.equal(role, 'host');
    await shot(page, `${engine.name()}-chat`);
    const link = page.getByRole('button', { name: 'autonomy-by-role-evaluation.md' });
    await link.focus();
    await page.keyboard.press('Enter');
    const viewer = page.getByRole('dialog', { name: 'autonomy-by-role-evaluation.md' });
    await viewer.getByRole('table').waitFor();
    await shot(page, `${engine.name()}-open`);
    await page.keyboard.press('Escape');
    await viewer.waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'autonomy-by-role-evaluation.md', 'focus goes back to the link');
    await page.getByRole('button', { name: 'notes', exact: true }).click();
    await page.locator('.toast', { hasText: "outside this project's folder" }).waitFor();
    assert.equal(await page.getByRole('dialog').count(), 0);
    assert.equal(await page.locator('.thread a[data-href="https://yoke.is"]').count(), 1);

    const guest = await open('&mode=guest');
    assert.equal(guest.role, 'guest');
    assert.equal(await guest.page.locator('.thread button.file-link').count(), 0);
    assert.equal(await guest.page.locator('.thread .file-link.none').first().textContent(), 'autonomy-by-role-evaluation.md (file not shared here)');
    await shot(guest.page, `${engine.name()}-guest`);
    console.log(`${engine.name()}: ok`);
  } finally {
    await browser.close();
  }
}
