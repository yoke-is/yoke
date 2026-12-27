// python3 scripts/check-ui.py --base origin/main -- node dev/selfMention.check.mjs
// A reminder to yourself: typing @ in the chat box offers your own name, marked You; picked
// and sent, it shows as your person pill in the message. A screenshot aid: with --base it only takes
// the before shot of the list there, and Vitest covers the logic. In Chromium and WebKit.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright-core';

const out = process.env.SELF_MENTION_SHOTS ?? mkdtempSync(join(tmpdir(), 'self-mention-'));
const tag = process.env.SHOT_TAG ?? 'after';
mkdirSync(out, { recursive: true });

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch({ headless: true });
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
    console.log({ tag, engine: engine.name(), rows: texts });
    const shot = join(out, `self-mention-offer-${tag}-${engine.name()}.png`);
    // The list opens above the box, outside it, and your row is at its top.
    await page.screenshot({ path: shot });
    console.log({ tag, shot });
    if (tag === 'before') continue;
    const mine = rows.filter({ hasText: /You$/ });
    assert.equal(await mine.count(), 1, `one row offers you: ${texts.join(' | ')}`);
    // Narrowed to your own name, Enter picks it.
    // A person's row is their name, with no @ in front of it.
    const name = (await mine.textContent()).replace(/ You$/, '');
    await page.keyboard.type(name);
    // Other groups may match the name too; People comes first, so Enter takes you.
    assert.deepEqual(await page.locator('.mentions .mention-row[data-kind="people"]').allTextContents(), [`${name} You`]);
    assert.equal(await page.locator('.mentions [aria-selected="true"]').textContent(), `${name} You`);
    await page.keyboard.press('Enter');
    await page.keyboard.type('renew the domain on Friday');
    await page.keyboard.press('Enter');
    const pill = page.locator('.msg', { hasText: 'renew the domain on Friday' }).locator('.bubble .person-mention');
    await pill.waitFor();
    assert.match(await pill.textContent(), new RegExp(`@${name}$`));
    const sent = join(out, `self-mention-sent-${tag}-${engine.name()}.png`);
    await page.locator('.msg').last().screenshot({ path: sent });
    console.log({ tag, shot: sent });
  } finally {
    await browser.close();
  }
}
