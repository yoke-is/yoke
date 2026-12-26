// Headless check: the Deploy tab draws on a second visit in the same browser, which reopens the view
// it was last on while the project's swarm is still being prepared: the Shipped by person chart, and
// no section (Preview, CI, the deployment inspection) says it couldn't read the project.
//   python3 scripts/check-ui.py -- node dev/shippedTwoVisits.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const url = new URL(process.env.YOKE_MOCK_URL);
  for (const [k, v] of [['signedin', '1'], ['silent', '1'], ['update', 'none'], ['kwmode', 'off'], ['slowswarm', '1']]) url.searchParams.set(k, v);
  for (const visit of [1, 2]) {
    await page.goto(url.href);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(async () => { localStorage.setItem('yoke.ship', 'deploys'); (await import('/src/app.ts')).setView('deploy'); });
    // Nothing is read until the swarm is ready, and the page keeps answering meanwhile.
    await page.getByText("Getting this project's swarm ready", { exact: false }).waitFor({ timeout: 10000 });
    await page.screenshot({ path: `${out}/${process.env.SHOT_TAG ?? 'after'}-visit-${visit}-preparing.png` });
    const chart = page.locator('.ship-graph').first();
    const failed = page.getByText("Couldn't read this project's tasks", { exact: false });
    await Promise.race([chart.waitFor(), failed.waitFor()]);
    await page.screenshot({ path: `${out}/${process.env.SHOT_TAG ?? 'after'}-visit-${visit}.png` });
    assert.equal(await failed.count(), 0, `visit ${visit}: the chart said it couldn't read the tasks`);
    assert.ok(await chart.isVisible(), `visit ${visit}: no chart`);
    await page.getByText('Inspecting deployment evidence', { exact: false }).waitFor({ state: 'detached', timeout: 10000 });
    await page.locator('.deploy-methods, .deploy-warning, .deploy-view [role="alert"]').first().waitFor({ timeout: 10000 });
    await page.screenshot({ path: `${out}/${process.env.SHOT_TAG ?? 'after'}-visit-${visit}-settled.png`, fullPage: true });
    for (const said of ["Couldn't read this project's site", "Couldn't read this project for CI", "Couldn't inspect this project's deployment process"]) {
      assert.equal(await page.getByText(said, { exact: false }).count(), 0, `visit ${visit}: ${said}`);
    }
  }
  console.log('shippedTwoVisits: ok');
} finally {
  await browser.close();
}
