// Headless check of the group mentions in a shared project: typing @al offers @all, @all-people
// and @all-agents, and the sent message shows the group as a pill.
//   python3 scripts/check-ui.py -- node dev/groupMention.check.mjs OUT_DIR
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
  const text = page.locator('.vc-box textarea');
  await text.waitFor();
  await page.waitForTimeout(1500);
  await text.click();
  await text.pressSequentially('@');
  await page.waitForTimeout(500);
  await text.pressSequentially('al');
  await page.waitForTimeout(300);
  const rows = await page.locator('.mentions li').allTextContents();
  console.log('rows for @al:', JSON.stringify(rows));
  await page.screenshot({ path: `${out}/${tag}-1-at-list.png` });
  if (tag === 'after') {
    const groups = rows.filter((r) => r.startsWith('@all'));
    assert.deepEqual(groups.map((r) => r.split(' ')[0]), ['@all', '@all-people', '@all-agents'], 'the three groups are offered');
    const firstTask = rows.findIndex((r) => r.startsWith('@task-'));
    if (firstTask >= 0) assert.ok(rows.indexOf(groups[0]) < firstTask, 'the groups come before tasks');
  }
  await page.keyboard.press('Enter');
  await text.pressSequentially('the launch moved to Friday.');
  await page.screenshot({ path: `${out}/${tag}-2-draft.png` });
  await page.keyboard.press('Enter');
  const pill = page.locator('.msg .bubble .mention', { hasText: '@all' });
  if (tag === 'after') {
    await pill.first().waitFor();
    console.log('pills:', JSON.stringify(await pill.allTextContents()), 'title:', await pill.first().getAttribute('title'));
    assert.equal(await pill.first().getAttribute('title'), 'Everyone here');
  }
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${out}/${tag}-3-sent.png` });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
