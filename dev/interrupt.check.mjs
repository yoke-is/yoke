// Headless check of interrupting a busy agent from the mock's thread.
//   python3 scripts/check-ui.py -- node dev/interrupt.check.mjs OUT_DIR   (ENGINE=webkit for WebKit)
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await (process.env.ENGINE === 'webkit' ? webkit.launch() : chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) }));
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(process.env.YOKE_MOCK_URL);
  await page.locator('html[data-mock-ready]').waitFor();
  const box = page.locator('.composer-wrap .vc-text');
  await box.waitFor();
  await box.click();
  await box.fill('@mock rerun the flaky test');
  await page.keyboard.press('Escape');
  await box.press('Enter');
  const offer = page.locator('.working .interrupt').last();
  await offer.waitFor();
  assert.equal(await offer.textContent(), ' · Interrupt');
  await page.screenshot({ path: `${out}/1-offered.png` });
  await offer.getByRole('button', { name: 'Interrupt' }).click();
  const confirm = page.locator('.interrupt.confirm').last();
  await confirm.waitFor();
  assert.match(await confirm.textContent(), /Escape ends mock's current turn mid-step, and the step under way is lost\./);
  await page.screenshot({ path: `${out}/2-confirm.png` });
  await confirm.getByRole('button', { name: 'Interrupt' }).click();
  const note = page.locator('.working.interrupted').last();
  await note.waitFor();
  assert.match(await note.textContent(), /^You interrupted mock at .+\. Escape ended its turn mid-step: what it was doing right then stopped unfinished, and it won't report on its task until it's told to go on\. Changes it had already made stay\.$/);
  const waiting = page.locator('.working.interrupted-wait').last();
  await waiting.waitFor();
  // Offered once the app reads the agent as idle: right after the interrupt, not at the next 20 s status read.
  await waiting.getByRole('button', { name: 'Tell it to go on' }).waitFor({ timeout: 5000 });
  assert.equal(await waiting.textContent(), "mock was interrupted, so no answer will come until it's told to go on. Tell it to go on");
  await page.screenshot({ path: `${out}/3-interrupted.png` });
  await waiting.getByRole('button', { name: 'Tell it to go on' }).click();
  await page.locator('.working.steered').last().waitFor();
  assert.equal(await page.locator('.msg.me .bubble').last().innerText(), 'Go on with what you were doing.');
  await page.getByText(/^Waiting for mock to pick it up, /).waitFor();
  await page.screenshot({ path: `${out}/4-told-to-go-on.png` });
  assert.deepEqual(errors, []);
  console.log('interrupt check passed');
} finally {
  await browser.close();
}
