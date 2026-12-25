// Headless check of emoji in the message box: names after a colon, the picker, and focus.
//   python3 scripts/check-ui.py -- node dev/composerEmoji.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const text = page.locator('.vc-box .vc-text');
  const words = () => text.evaluate((t) => t.value);
  const caret = () => text.evaluate((t) => [t.selectionStart, t.selectionEnd]);
  const focused = () => text.evaluate((t) => document.activeElement === t);
  const picker = page.locator('.emoji-picker');
  const suggestions = page.locator('.emoji-suggestions');
  const open = async (query) => {
    await page.goto(`${process.env.YOKE_MOCK_URL}?calm&silent&update=none${query}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await text.waitFor();
    await page.waitForTimeout(1500);
  };
  const inView = async (what, name) => {
    const b = await what.boundingBox(), v = page.viewportSize();
    assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.width <= v.width && b.y + b.height <= v.height, `${name}: ${JSON.stringify(b)}`);
  };
  await open('');
  const sent = await page.locator('.msg.me').count();

  // A colon and a name, in the middle of a draft.
  await text.click();
  await page.keyboard.type('Shipped  today');
  for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowLeft');
  await page.keyboard.type(':hap');
  await suggestions.waitFor();
  assert.match(await suggestions.ariaSnapshot(), /option ":grinning:" \[selected\]/);
  await inView(suggestions, 'suggestions');
  await page.screenshot({ path: `${out}/1-colon.png` });
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  assert.equal(await words(), 'Shipped 😄 today');
  assert.deepEqual(await caret(), [10, 10]);
  assert.ok(await focused());
  // Undo takes it back.
  await page.keyboard.press('Meta+z');
  assert.equal(await words(), 'Shipped :hap today');
  await page.keyboard.press('Meta+a');

  // Selecting everything closes the suggestions at once.
  await page.keyboard.type(':hap');
  await suggestions.waitFor();
  await page.keyboard.press('Meta+a');
  await suggestions.waitFor({ state: 'hidden' });

  // Ordinary colons, an address and code offer nothing.
  for (const s of ['Meet at 10:30', 'see https://hap', 'note:hap', '`:hap']) {
    await page.keyboard.press('Meta+a');
    await page.keyboard.type(s);
    assert.ok(await suggestions.isHidden(), s);
  }

  // The picker, over a selection.
  await page.keyboard.press('Meta+a');
  await page.keyboard.type('Launch now');
  await text.evaluate((t) => t.setSelectionRange(7, 10));
  await page.getByRole('button', { name: 'Emoji', exact: true }).click();
  await picker.waitFor();
  await inView(picker, 'picker');
  await page.screenshot({ path: `${out}/2-picker.png` });
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Escape');
  assert.ok(await picker.isHidden() && await focused());
  assert.equal(await words(), 'Launch now');
  assert.deepEqual(await caret(), [7, 10]);
  await page.getByRole('button', { name: 'Emoji', exact: true }).click();
  await page.keyboard.type('rocket');
  await page.screenshot({ path: `${out}/3-search.png` });
  await page.keyboard.press('Enter');
  assert.equal(await words(), 'Launch 🚀');
  assert.ok(await picker.isHidden() && await focused());
  // By pointer too.
  await page.getByRole('button', { name: 'Emoji', exact: true }).click();
  await picker.locator('.emoji-pick[title=":tada:"]').click();
  assert.equal(await words(), 'Launch 🚀🎉');
  assert.ok(await focused());
  // A press elsewhere closes it.
  await page.getByRole('button', { name: 'Emoji', exact: true }).click();
  await page.mouse.click(640, 200);
  assert.ok(await picker.isHidden());
  // Nothing above was sent.
  assert.equal(await page.locator('.msg.me').count(), sent);

  // The narrowest window, someone invited, and a channel.
  await page.setViewportSize({ width: 760, height: 560 });
  await open('&mode=guest&demochannels');
  await page.getByRole('button', { name: 'Emoji', exact: true }).click();
  await picker.waitFor();
  await inView(picker, 'narrow picker');
  await page.screenshot({ path: `${out}/4-narrow-guest.png` });
  await page.keyboard.press('Enter');
  assert.equal(await words(), '👍');
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
