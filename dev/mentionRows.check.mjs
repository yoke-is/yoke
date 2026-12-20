// Headless check: a message that @-mentions the host turns its project's sidebar row and its Inbox
// entry blue until it is opened. Opening one from the Inbox clears both, as opening the other from
// the chat's rail does; with neither left, the Inbox has no Mentions section.
//   python3 scripts/check-ui.py -- node dev/mentionRows.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { openProjectMenu } from './projectMenu.mjs';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?people&mentioned&relay=up&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.locator('.msg', { hasText: 'the launch date moved' }).first().waitFor();
  const mention = await page.evaluate(() => {
    const probe = document.createElement('i');
    probe.style.color = 'var(--mention-text)';
    document.body.append(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    return c;
  });
  const openProjects = () => openProjectMenu(page);
  await openProjects();
  const row = page.locator('ul.projects .proj').first();
  const rowState = async () => (await openProjects(), row.evaluate((r) => ({ blue: r.classList.contains('mentioned'), badge: r.querySelector('.mention-badge')?.textContent ?? null, name: getComputedStyle(r.querySelector('.name-text')).color })));
  const inboxBlue = () => page.locator("section[aria-label='Mentions'] .inbox-item.mentioned").evaluateAll((els) => els.map((e) => ({ text: e.querySelector('.inbox-text').textContent, who: getComputedStyle(e.querySelector('.inbox-who')).color })));

  let state = await rowState();
  console.log('row', state);
  assert.deepEqual([state.blue, state.badge, state.name], [true, '@2', mention], 'the first project row is blue, counting both mentions');
  assert.equal(await page.locator('ul.projects .proj.mentioned').count(), 1, 'only the mentioned project is blue');

  await page.locator('nav.side button', { hasText: 'Inbox' }).first().click();
  await page.locator('section[aria-label="Mentions"]').waitFor();
  let blue = await inboxBlue();
  console.log('inbox', blue);
  assert.equal(blue.length, 2, 'each mention has a blue Inbox entry');
  assert.ok(blue.every((b) => b.who === mention), 'the entries use --mention-text');
  await page.locator('nav.side').screenshot({ path: `${out}/mention-rows${tag}-sidebar.png` });
  await page.locator('main.inbox').screenshot({ path: `${out}/mention-rows${tag}-inbox.png` });

  await page.locator("section[aria-label='Mentions'] .inbox-item.mentioned", { hasText: 'pricing copy' }).click();
  await page.locator('.msg', { hasText: 'pricing copy' }).first().waitFor();
  await page.waitForTimeout(300);
  state = await rowState();
  assert.deepEqual([state.blue, state.badge], [true, '@'], 'opening one from the Inbox leaves one');
  assert.equal(await page.locator('.rail-answer.mention').count(), 1, 'and clears its rail mark too');

  await page.locator('.rail-answer.mention').first().click();
  await page.waitForTimeout(300);
  state = await rowState();
  assert.deepEqual([state.blue, state.badge], [false, null], 'opening the other from the rail clears the row');
  await page.locator('nav.side button', { hasText: 'Inbox' }).first().click();
  await page.locator('main.inbox').waitFor();
  // The Inbox draws a section only while something is in it, so with both mentions opened the
  // Mentions section is gone, not left empty.
  await page.locator('section[aria-label="Mentions"]').waitFor({ state: 'detached' });
  blue = await inboxBlue();
  assert.equal(blue.length, 0, 'and its Inbox entry');
  await page.locator('nav.side').screenshot({ path: `${out}/mention-rows${tag}-cleared.png` });
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
