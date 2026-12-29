// Headless check of @-mentioning people in a shared project: the composer's @ list, then the sent
// message's person pill.
//   python3 scripts/check-ui.py -- node dev/personMention.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?members=3&photos&calm&silent&relay=up`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const text = page.locator('.vc-box .vc-text');
  await text.waitFor();
  await page.waitForTimeout(1500);
  await text.click();
  await text.pressSequentially('@');
  await page.waitForTimeout(500);
  await text.pressSequentially('p');
  await page.waitForTimeout(300);
  const rows = await page.locator('.mentions li').allTextContents();
  console.log('rows for @p:', JSON.stringify(rows));
  // A person's row shows their name, among the other kinds the @ list offers.
  const people = await page.locator('.mentions li[data-kind="people"] b').allTextContents();
  await page.screenshot({ path: `${out}/${tag}-1-at-list.png` });
  if (tag === 'after') assert.deepEqual(people, ['Priya Nair'], 'Priya is offered as a person');
  await page.keyboard.press('Enter');
  await text.pressSequentially('can you and @Sam-Ortiz check the launch copy?');
  await page.screenshot({ path: `${out}/${tag}-2-draft.png` });
  await page.keyboard.press('Enter');
  const pill = page.locator('.msg .bubble .person-mention');
  if (tag === 'after') {
    await pill.first().waitFor();
    console.log('pills:', JSON.stringify(await pill.allTextContents()));
  }
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${out}/${tag}-3-sent.png` });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
