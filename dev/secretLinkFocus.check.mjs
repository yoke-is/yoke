// Headless check: closing the Secret link dialog of a task or an epic puts the keyboard back on Secret
// link, also when the Board redrew under the dialog. In Chromium and WebKit.
//   python3 scripts/check-ui.py -- node dev/secretLinkFocus.check.mjs
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

async function run(type) {
  const browser = await type.launch({ headless: true });
  const lost = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.view-toggle button[aria-label^="Build"]').click();
    const link = page.locator('.drawer .secret-link-button');
    const dialog = page.getByRole('dialog', { name: 'Share a secret link', exact: true });
    const card = (id) => page.evaluate(async (id) => (await import('/src/board.ts')).openBead(id), id);
    for (const [kind, id] of [['epic', 'yoke-7k2'], ['task', 'yoke-7k2.4']]) {
      await card(id);
      await page.locator(`.drawer [data-focus-key$=":${id}"].secret-link-button`).waitFor();
      for (const press of ['click', 'Enter']) for (const leave of ['Escape', 'Close']) {
        await (press === 'click' ? link.click() : link.press(press));
        await dialog.waitFor();
        const was = await link.elementHandle();
        await card(id);
        await page.waitForFunction((el) => !el.isConnected, was);
        await (leave === 'Escape' ? page.keyboard.press('Escape') : dialog.getByRole('button', { name: 'Close', exact: true }).click());
        await dialog.waitFor({ state: 'detached' });
        if (!await link.evaluate((el) => el === document.activeElement)) lost.push(`${kind}: ${press}, ${leave}`);
      }
    }
  } finally {
    await browser.close();
  }
  assert.deepEqual(lost, [], `${type.name()} lost the keyboard`);
}

const ran = await Promise.allSettled([chromium, webkit].map(run));
for (const r of ran) if (r.reason) console.error(r.reason.message);
assert.ok(ran.every((r) => r.status === 'fulfilled'));
console.log('ok: closing Secret link keeps the keyboard, in Chromium and WebKit');
