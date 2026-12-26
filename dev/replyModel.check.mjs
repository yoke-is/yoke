// Headless check that each of the Concierge's replies names the model that wrote it, wide, narrow and
// in an invited person's window.
//   python3 scripts/check-ui.py -- node dev/replyModel.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?models&silent`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const said = (id) => page.locator(`.thread-panel .msg.spoken[data-msg="${id}#0"] .who-at`);
  const asked = ['01MODELNONE', '01MODELOPUS', '01MODELCODEX', '01MODELLATE'];
  // An answer shows in its message's thread.
  const open = async (id) => {
    await page.getByText('1 reply', { exact: true }).nth(asked.indexOf(id)).click();
    await said(id).waitFor();
    return said(id);
  };

  assert.equal(await (await open('01MODELNONE')).locator('.who-model').count(), 0, 'a reply whose model is unknown names none');
  const late = await open('01MODELLATE');
  assert.equal(await late.locator('.who-model').count(), 0);
  // The model comes a little after the reply, which is on screen by then.
  await page.evaluate(() => window.__nameModel());
  await late.locator('.who-model').waitFor();
  assert.match(await late.innerText(), /\d.* · Fable 5\.2$/);

  const codex = await open('01MODELCODEX');
  assert.match(await codex.innerText(), /\d.* · Codex$/);
  const opus = await open('01MODELOPUS');
  assert.match(await opus.innerText(), /\d.* · Opus 5\.5$/);
  assert.equal(await opus.locator('.who-model').getAttribute('title'), 'Written by claude-opus-5-5');
  for (const width of [1280, 900]) {
    await page.setViewportSize({ width, height: 860 });
    assert.ok(await opus.evaluate((e) => e.scrollWidth <= e.clientWidth), `the line is cut off at ${width}px`);
    await page.screenshot({ path: `${out}/reply-model-${width}.png` });
  }
  // In an invited person's window.
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto(`${process.env.YOKE_MOCK_URL}?models&silent&mode=guest&relay=up`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.getByText('Who has the export task?').first().waitFor();
  const guest = await open('01MODELOPUS');
  assert.match(await guest.innerText(), /\d.* · Opus 5\.5$/);
  await page.screenshot({ path: `${out}/reply-model-guest.png` });
  assert.deepEqual(errors, []);
  console.log('reply model: ok');
} finally {
  await browser.close();
}
