// Headless check of @-mentioning people in a shared project: the composer's @ list, then the sent
// message's person pill, which shows their card under the pointer and no tooltip beside it.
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
  const priya = page.locator('.msg .bubble button.person-mention').first();
  await priya.hover();
  await page.locator('.person-card').waitFor();
  await page.screenshot({ path: `${out}/${tag}-4-card.png` });
  // The browser shows the nearest `title` at or above what the pointer is on.
  const titles = await priya.evaluate((el) => [el, ...el.querySelectorAll('*')].map((n) => n.closest('[title]')?.title ?? null).filter(Boolean));
  const cdp = await page.context().newCDPSession(page);
  const { root } = await cdp.send('DOM.getDocument');
  const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '.msg .bubble button.person-mention' });
  const { nodes } = await cdp.send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false });
  assert.deepEqual([titles, nodes[0].description?.value], [[], 'Priya Nair'], 'no tooltip beside the card, and their full name still describes the mention');
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
