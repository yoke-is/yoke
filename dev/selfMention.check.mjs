// python3 scripts/check-ui.py --base origin/main -- node dev/selfMention.check.mjs
// A reminder to yourself: typing @ in the chat box offers your own name last, marked You; picked
// and sent, it shows as your person pill in the message. A screenshot aid: with --base it only takes
// the before shot of the list there, and Vitest covers the logic.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const out = process.env.SELF_MENTION_SHOTS ?? mkdtempSync(join(tmpdir(), 'self-mention-'));
const tag = process.env.SHOT_TAG ?? 'after';
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2 });
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  const box = page.locator('.composer-wrap .vc-text').first();
  await box.waitFor();
  await box.click();
  await page.keyboard.type('@');
  const rows = page.locator('.mentions li');
  await rows.first().waitFor();
  const texts = await rows.allTextContents();
  console.log({ tag, rows: texts });
  const shot = join(out, `self-mention-offer-${tag}.png`);
  // The list opens above the box, outside it: the window's lower half shows both.
  await page.screenshot({ path: shot, clip: { x: 0, y: 330, width: 1100, height: 430 } });
  console.log({ tag, shot });
  if (tag === 'before') process.exit(0);
  const mine = rows.filter({ hasText: /You$/ });
  assert.equal(await mine.count(), 1, `one row offers you: ${texts.join(' | ')}`);
  // Narrowed to your own name, Enter picks it.
  const handle = (await mine.textContent()).replace(/ You$/, '');
  await page.keyboard.type(handle.slice(1));
  // Other groups may match the name too; People comes first, so Enter takes you.
  assert.deepEqual(await page.locator('.mentions .mention-row[data-kind="people"]').allTextContents(), [`${handle} You`]);
  assert.equal(await page.locator('.mentions [aria-selected="true"]').textContent(), `${handle} You`);
  await page.keyboard.press('Enter');
  await page.keyboard.type('renew the domain on Friday');
  await page.keyboard.press('Enter');
  const pill = page.locator('.msg .bubble .person-mention').last();
  await pill.waitFor();
  console.log({ tag, pill: await pill.textContent() });
  const sent = join(out, `self-mention-sent-${tag}.png`);
  await page.locator('.msg').last().screenshot({ path: sent });
  console.log({ tag, shot: sent });
} finally {
  await browser.close();
}
