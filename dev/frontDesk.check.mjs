// Headless look at the Agents panel's Front desk picker: it starts on the project lead, offers the
// project's agents, and keeps the one chosen.
//   python3 scripts/check-ui.py -- node dev/frontDesk.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(process.env.YOKE_MOCK_URL);
  await page.locator('html[data-mock-ready]').waitFor();
  const panel = page.locator('aside.panel');
  const picker = panel.locator('select[aria-label="Front desk"]');
  await picker.waitFor();
  assert.equal(await picker.inputValue(), '', 'starts on the project lead');
  const options = await picker.locator('option').evaluateAll((os) => os.map((o) => ({ value: o.value, text: o.textContent })));
  assert.deepEqual(options[0], { value: '', text: 'Project lead' });
  assert.deepEqual(await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('front_desks')), {}, 'nothing chosen yet');
  assert.ok(options.length > 1, `agents offered: ${JSON.stringify(options)}`);
  await panel.screenshot({ path: `${out}/front-desk-lead.png` });
  const desk = options[1];
  await picker.selectOption(desk.value);
  // Wait for what the backend keeps, read back as a fresh start would, not for the picker.
  const kept = await (await page.waitForFunction(async (value) => {
    const desks = await window.__TAURI_INTERNALS__.invoke('front_desks');
    return Object.values(desks).includes(value) && desks;
  }, desk.value)).jsonValue();
  assert.equal(Object.keys(kept).length, 1, `only the shown project: ${JSON.stringify(kept)}`);
  // Re-read on every poll: a redraw can replace the picker.
  await page.waitForFunction(() => {
    const select = document.querySelector('aside.panel select[aria-label="Front desk"]');
    return !!select && !select.disabled;
  });
  assert.equal(await picker.inputValue(), desk.value);
  await panel.screenshot({ path: `${out}/front-desk-chosen.png` });
  console.log(JSON.stringify({ options: options.map((o) => o.text), chosen: desk.text, kept }));
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
