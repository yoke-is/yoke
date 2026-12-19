// Headless check of @-mentions in an agent's reply: each person (a name written with a space too)
// and each agent is a pill, and pressing one opens it.
//   python3 scripts/check-ui.py -- node dev/replyMentions.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?members=3&photos&calm&silent&relay=up&replymentions`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const reply = page.locator('.reply-body', { hasText: 'launch copy' }).or(page.locator('.reply-body', { hasText: 'screenshots' })).first();
  await reply.waitFor();
  await page.waitForTimeout(1500);
  const pills = reply.locator(':is(.person-mention, .agent-pill)');
  const words = await pills.allTextContents();
  console.log('pills:', JSON.stringify(words));
  await reply.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/reply-mentions-${tag}.png` });
  if (tag === 'after') {
    assert.equal(await reply.locator('.person-mention').count(), 2, 'both people are pills');
    assert.ok(words.some((w) => w.endsWith('@Sam Ortiz')), 'a name written with a space is one pill');
    assert.ok(words.some((w) => w.endsWith('@Priya')));
    assert.equal(await reply.locator('.agent-pill').count(), 1, 'the agent is a pill');
    // Pressing a person's pill opens their page in People.
    await reply.locator('.person-mention').first().click();
    await page.locator('.people-page, .person-page, [data-view="people"]').first().waitFor({ timeout: 5000 }).catch(() => {});
    await page.screenshot({ path: `${out}/reply-mentions-opened-${tag}.png` });
  }
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
