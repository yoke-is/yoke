// Headless check: Settings' Concierge section picks what the open project's Concierge runs on. Codex is
// greyed out with the reason unless its Kitchen can lead with it, a pick is still there when Settings opens again, another project keeps its
// own, a kitchen too old to switch says so and the pick goes back, and a Mac where Claude Code is signed out says so on each Claude pick.
//   python3 scripts/check-ui.py -- node dev/conciergeModel.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const start = async (query) => {
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent=1&update=none${query}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  };
  /** Leaves Settings and opens it again on the project at `index`, back at its Concierge section. */
  const settingsOf = async (index) => {
    await page.evaluate(async (i) => {
      const app = await import('/src/app.ts');
      app.setMode({ kind: 'view' });
      app.select(app.state.projects[i].id);
      app.setMode({ kind: 'settings' });
    }, index);
    const select = page.locator('.concierge-model-settings select');
    await page.waitForFunction(() => document.querySelector('.concierge-model-settings select')?.disabled === false);
    await select.scrollIntoViewIfNeeded();
    return select;
  };

  await start('');
  let select = await settingsOf(0);
  assert.equal(await select.inputValue(), 'default');
  assert.equal(await select.locator('option', { hasText: 'Codex' }).textContent(), "Codex: needs a newer Kitchen, the swarm engine, on this Mac");
  assert.equal(await select.locator('option', { hasText: 'Codex' }).evaluate((o) => o.disabled), true);
  await select.selectOption('fable');
  await page.locator('.concierge-model-settings [role=status]', { hasText: 'now runs on Claude Fable' }).waitFor();
  await page.screenshot({ path: `${out}/concierge-model.png` });
  assert.equal(await (await settingsOf(1)).inputValue(), 'default', 'another project keeps its own');
  select = await settingsOf(0);
  assert.equal(await select.inputValue(), 'fable', 'the pick is kept');

  await start('&kitchen=old');
  select = await settingsOf(0);
  await select.selectOption('opus');
  await page.locator('.concierge-model-settings [role=status]', { hasText: 'too old' }).waitFor();
  assert.equal(await select.inputValue(), 'default', 'a refused pick goes back');
  await page.screenshot({ path: `${out}/concierge-model-old-kitchen.png` });

  await start('&kitchen=codex');
  select = await settingsOf(0);
  await select.selectOption('codex');
  await page.locator('.concierge-model-settings [role=status]', { hasText: 'now runs on Codex' }).waitFor();
  assert.equal(await (await settingsOf(0)).inputValue(), 'codex', 'Codex is kept too');
  await page.screenshot({ path: `${out}/concierge-model-codex.png` });

  await start('&claude=out');
  select = await settingsOf(0);
  const labels = await select.locator('option').evaluateAll((all) => all.filter((o) => o.disabled).map((o) => o.textContent));
  assert.deepEqual(labels.slice(0, 3), ["Claude Code's default model", 'Claude Opus', 'Claude Fable'].map((l) => `${l}: not signed in on this Mac`));
  await page.screenshot({ path: `${out}/concierge-model-signed-out.png` });
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
