// Headless check of Cancel setup pressed while Start runs, in the mock: once Start answers, the setup
// says what it said, that the worker runs (with Disconnect worker) or that setup stopped.
// SHOT_TAG=before only takes the pictures.
//   python3 scripts/check-ui.py -- node dev/workerCancel.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { openSettings } from './settings.mjs';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const errors = [];
async function canceled(name, refusal) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?worker-start-waits&worker-one-mac&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await openSettings(page);
  const macs = page.locator('section.macs-section');
  await macs.getByRole('button', { name: 'Add a Mac' }).click();
  const setup = macs.locator('#mac-setup');
  const press = (label) => setup.getByRole('button', { name: label }).click();
  await setup.locator('.worker-mac input').first().check();
  await setup.getByLabel('Project folder on that Mac').fill('/Users/marlow/Projects/shop-app');
  await press('Check this Mac');
  await press('Set up this Mac');
  await press(/^Sign in to Claude/);
  await setup.locator('input[aria-label="Claude sign-in code"]').fill('demo-code');
  await press('Complete Claude sign-in');
  // Signed in to both, setup presses Start by itself.
  await press(/^Sign in to Codex/);
  await page.waitForFunction(() => window.__answerStart);
  await press('Cancel setup');
  await setup.getByText('Cancellation requested.').waitFor();
  await page.evaluate((r) => window.__answerStart(r), refusal);
  if (tag === 'after') {
    await setup.getByText('Cancellation requested.').waitFor({ state: 'detached' });
    const text = await setup.innerText();
    const [said, button] = refusal ? [refusal, 'Start worker agents'] : ['Worker agents are running on the preview Mac.', 'Disconnect worker'];
    assert.ok(text.includes(said), text);
    assert.equal(await setup.getByRole('button', { name: button }).count(), 1);
  } else await page.waitForTimeout(500);
  await setup.screenshot({ path: `${out}/worker-cancel-${name}-${tag}.png` });
  await page.close();
}
try {
  await Promise.all([canceled('running'), canceled('stopped', 'Worker setup stopped.')]);
  assert.deepEqual(errors, []);
  console.log('worker cancel: ok');
} finally {
  await browser.close();
}
