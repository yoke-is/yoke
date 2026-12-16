// Headless check of Settings → Autonomy's agent instructions in the mock: the shown text follows
// the slider, an unsaved edit survives moving away and back, Save keeps the host's wording, and
// Use Yoke's wording goes back to the generated text.
//   python3 scripts/check-ui.py -- node dev/autonomyInstructions.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
// Settings opens from the account's "Settings and updates" menu.
async function openSettings(page) {
  await page.getByRole('button', { name: 'Settings and updates' }).click();
  await page.getByRole('menuitem', { name: /^Settings/ }).first().click();
}
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(process.env.YOKE_MOCK_URL);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(() => localStorage.removeItem('yoke-mock-autonomy-instructions'));
  await openSettings(page);
  const slider = page.getByRole('slider', { name: 'How autonomous should Yoke be?' });
  await slider.waitFor();
  const text = page.locator('textarea[name="autonomy-instructions"]');
  const level = async (i) => {
    await slider.evaluate((el, v) => { el.value = String(v); el.dispatchEvent(new Event('input', { bubbles: true })); }, i);
  };
  await level(4);
  await page.getByText('Agent instructions at YOLO').waitFor();
  assert.match(await text.inputValue(), /^- Autonomy is YOLO\. Act on everything below Very high risk/);
  assert.equal(await page.getByRole('button', { name: "Use Yoke's wording" }).isDisabled(), true, 'already on the default');
  await page.locator('section.autonomy').screenshot({ path: `${out}/1-yolo.png` });
  await level(2);
  await page.getByText('Agent instructions at Teammate').waitFor();
  assert.match(await text.inputValue(), /^- Autonomy is Teammate\. Act on everything below Medium risk/);
  await page.locator('section.autonomy').screenshot({ path: `${out}/2-teammate.png` });
  await level(0);
  assert.match(await text.inputValue(), /Autonomy is Intern\. Ask the host before you change anything/);
  // An unsaved edit stays with its level while the slider moves.
  await level(4);
  await text.fill('- Autonomy is YOLO. Ship everything below Very high; ask only for money.');
  assert.equal(await page.getByRole('button', { name: "Use Yoke's wording" }).isDisabled(), false);
  await level(2);
  assert.match(await text.inputValue(), /Autonomy is Teammate/);
  await level(4);
  assert.equal(await text.inputValue(), '- Autonomy is YOLO. Ship everything below Very high; ask only for money.');
  await page.getByRole('button', { name: 'Save autonomy' }).click();
  await page.getByText('Saved autonomy.').waitFor();
  assert.equal(await text.inputValue(), '- Autonomy is YOLO. Ship everything below Very high; ask only for money.');
  await page.getByText('Your wording.').waitFor();
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('yoke-mock-autonomy-instructions')));
  assert.deepEqual(Object.keys(saved), ['yolo']);
  await page.locator('section.autonomy').screenshot({ path: `${out}/3-yolo-own.png` });
  // Edits on two levels both save; a refused save keeps the unsaved wording.
  await level(2);
  await text.fill('- Autonomy is Teammate. Ask before any merge.');
  await level(4);
  await text.fill('- Autonomy is YOLO. Ship it. MOCK-REFUSE');
  await page.getByRole('button', { name: 'Save autonomy' }).click();
  await page.getByText("Keep a level's instructions under 8000 characters.").waitFor();
  assert.equal(await text.inputValue(), '- Autonomy is YOLO. Ship it. MOCK-REFUSE', 'a refused save keeps the edit');
  await text.fill('- Autonomy is YOLO. Ship it.');
  await page.getByRole('button', { name: 'Save autonomy' }).click();
  await page.getByText('Saved autonomy.').waitFor();
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('yoke-mock-autonomy-instructions'))), { teammate: '- Autonomy is Teammate. Ask before any merge.', yolo: '- Autonomy is YOLO. Ship it.' });
  await level(2);
  assert.equal(await text.inputValue(), '- Autonomy is Teammate. Ask before any merge.');
  await page.getByRole('button', { name: "Use Yoke's wording" }).click();
  await level(4);
  // Back to Yoke's wording.
  await page.getByRole('button', { name: "Use Yoke's wording" }).click();
  assert.match(await text.inputValue(), /^- Autonomy is YOLO\. Act on everything below/);
  await page.getByRole('button', { name: 'Save autonomy' }).click();
  await page.getByText("Yoke's wording for this level").waitFor();
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('yoke-mock-autonomy-instructions'))), {});
  assert.match(await text.inputValue(), /^- Autonomy is YOLO\. Act on everything below/);
  // Instructions that couldn't be read: the box stays locked, before and after a Save.
  await page.goto(`${process.env.YOKE_MOCK_URL}?autonomy-unreadable`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await openSettings(page);
  await page.getByText('Saved autonomy instructions could not be read.').waitFor();
  assert.equal(await text.isDisabled(), true);
  await page.getByRole('button', { name: 'Save autonomy' }).click();
  await page.getByText('Saved autonomy.').waitFor();
  assert.equal(await text.isDisabled(), true, 'a save does not unlock unreadable instructions');
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
