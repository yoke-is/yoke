// Headless look at what an invited person's messages say while the host is away or the project can't be
// reached: saved, not failed, with what they can do meanwhile, in a wide and a narrow window.
//   python3 scripts/check-ui.py --base origin/main -- node dev/guestSaved.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';

const out = process.argv[2] ?? tmpdir();
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true });
try {
  const errors = [];
  for (const [flag, said] of [['hostaway', "Saved. It goes to the owner when they're back."], ['norelay', 'Saved on this Mac.']]) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?mode=guest&${flag}&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const box = page.locator('.composer-wrap .vc-text').first();
    for (const text of ['Could the header go blue?', 'And the footer too, please.']) {
      await box.fill(text);
      await box.press('Enter');
      await page.locator('.msg.pending', { hasText: text }).waitFor();
    }
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${out}/${flag}-${tag}.png` });
    await page.setViewportSize({ width: 760, height: 700 });
    await page.screenshot({ path: `${out}/${flag}-narrow-${tag}.png` });
    const waiting = page.locator('.msg.pending');
    assert.equal(await waiting.count(), 2, 'both messages wait');
    const lines = (await waiting.locator('.working').allTextContents()).map((l) => l.trim());
    console.log(flag, lines);
    assert.equal(lines[0], 'Saved', 'the older one is brief');
    assert.ok(lines[1].startsWith(said) && lines[1].includes('You can keep sending'), lines[1]);
    for (const el of await waiting.locator('.bubble').all()) assert.equal(await el.evaluate((n) => getComputedStyle(n).opacity), '1', 'not greyed out');
    for (const el of await waiting.all()) {
      const [bubble, line] = [await el.locator('.bubble').boundingBox(), await el.locator('.working').boundingBox()];
      assert.ok(line.y >= bubble.y + bubble.height, 'the line is under its message');
    }
    for (const el of await waiting.all()) assert.ok(await el.evaluate((n) => n.scrollWidth <= n.clientWidth), 'the line wraps inside the chat');
    await page.close();
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
