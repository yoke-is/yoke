// Headless check, in Chromium and WebKit, that a fold keeps a press Yoke redraws during: Needs and
// Only they can do in a person's panel, and Share's invite history. The redraw held during the
// press comes before the browser's toggle event, so it must not put the fold back.
//   python3 scripts/check-ui.py -- node dev/foldPress.check.mjs
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const failures = [];
  /** Press `fold`'s summary three times, with the app's own redraw asked for during each press. */
  const pressThrice = async (name, fold) => {
    let open = await fold.evaluate((d) => d.open);
    for (let n = 1; n <= 3; n++) {
      open = !open;
      // Hover waits for the summary to stay put; the press is then by hand.
      await fold.locator('summary').hover();
      await page.mouse.down();
      await page.evaluate(async () => { window.__draws = 0; window.__drew = () => window.__draws++; (await import('/src/app.ts')).render(); });
      assert.equal(await page.evaluate(() => window.__draws), 0, 'no redraw while the button is down');
      await page.mouse.up();
      await page.waitForFunction(() => window.__draws > 0, null, { timeout: 2000 });
      // Past the toggle event, and a redraw after it.
      await page.waitForTimeout(200);
      await page.evaluate(async () => (await import('/src/app.ts')).render());
      const now = await fold.evaluate((d) => d.open);
      if (now !== open) failures.push(`${name}: press ${n} left it ${now ? 'open' : 'closed'}`);
      open = now;
    }
  };

  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&relay=up&people&dms&personpanel&library=demo`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('.person-pill', { hasText: 'Priya Nair' }).first().click();
  await pressThrice('Needs', page.locator('aside.person-panel details.person-needs'));
  await pressThrice('Only they can do', page.locator('aside.person-panel details.person-only'));

  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&relay=up&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  // An invite made before Share opens, so there is a history to fold.
  await page.evaluate(async () => {
    const { state } = await import('/src/app.ts');
    await window.__TAURI_INTERNALS__.invoke('room_link', { id: state.selected, role: 'viewer', lasts: null });
  });
  await page.locator('.side button.people-invite').click();
  await pressThrice('Invite history', page.locator('[role="dialog"][aria-label^="Share the "] details.share-history'));

  if (failures.length) { console.error(engine.name(), failures); process.exitCode = 1; }
  else console.log(`${engine.name()}: every fold kept each press through a redraw`);
  await browser.close();
}
