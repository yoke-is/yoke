// Headless check of @-mentions in an agent's reply: each person (a name written with a space too)
// and each agent is a pill, and pressing a person's opens their side panel beside the chat.
//   python3 scripts/check-ui.py -- node dev/replyMentions.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { openReplies } from './threadFixture.mjs';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?members=3&photos&calm&silent&relay=up&replymentions`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const reply = (await openReplies(page, 'screenshots')).locator('.reply-body', { hasText: 'screenshots' });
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
    // The answer's words are grey; the names in them are not.
    const ink = (l) => l.evaluateAll((els) => els.map((e) => getComputedStyle(e).color));
    assert.deepEqual([await ink(reply), await ink(pills)], [['rgb(85, 83, 75)'], Array(3).fill('rgb(21, 20, 15)')], 'names in full ink in a grey answer');
    // Pressing a person's pill opens their side panel in the thread's place.
    const sam = reply.locator('.person-mention', { hasText: '@Sam Ortiz' });
    await sam.click();
    const panel = page.locator('aside.person-panel');
    await panel.waitFor({ timeout: 5000 });
    assert.equal(await panel.locator('.side-panel-head h3').innerText(), 'Sam Ortiz');
    assert.equal(await page.locator('main.person-page').count(), 0, 'the chat stays in place');
    await page.screenshot({ path: `${out}/reply-mentions-opened-${tag}.png` });
    assert.equal(await page.locator('.thread-panel').count(), 0, 'one panel at a time');
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'detached', timeout: 5000 });
  }
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
