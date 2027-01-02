// Run with: python3 scripts/check-ui.py --base origin/main -- node dev/fnCountdown.check.mjs OUT_DIR
// Fn to talk: letting go counts down in the bar, as Speak does, before the words go. Fn again stops
// it and keeps the words; a click in the box holds it; left alone, it sends.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Start this check with check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';
const url = new URL('voice.html?mode=ptt&at=4300', process.env.YOKE_MOCK_URL);
const WORDS = "Well, I don't wish to see it any more, observed Phebe.";

for (const [name, kind] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await kind.launch({ headless: true });
  try {
    const context = await browser.newContext({
      viewport: { width: 760, height: 420 },
      deviceScaleFactor: 2,
      ...(name === 'chromium' ? { recordVideo: { dir: join(output, `video-${tag}`), size: { width: 760, height: 420 } } } : {}),
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    await page.goto(url.href);
    const state = page.locator('.vc-state');
    const box = page.getByRole('textbox', { name: 'Message' });
    const sent = page.locator('#sent');
    const key = (type) => page.evaluate((t) => window.dispatchEvent(new KeyboardEvent(t, { key: 'Fn', code: 'Fn', bubbles: true })), type);
    const words = () => box.evaluate((el) => el.value ?? el.textContent);
    const shot = (what) => page.screenshot({ path: join(output, `fn-${what}-${name}-${tag}.png`) });
    /** The state's words, once they are ones `re` matches. */
    const says = (re) => state.filter({ hasText: re }).waitFor();
    const hold = async () => {
      await key('keydown');
      await says(/Listening|Hearing you/);
      await key('keyup');
    };
    await says(/Fn to talk/);

    await hold();
    await page.waitForTimeout(600);
    await shot('let-go');
    console.log(`${name}, let go: ${await state.innerText()} | sent: ${JSON.stringify(await sent.innerText())}`);
    await says(/^Sending in \ds$/);
    assert.equal(await words(), WORDS);

    await key('keydown');
    await says(/Listening|Hearing you/);
    // The mock says its words again at each press; another key with Fn ends this one without a send of its own.
    await page.keyboard.press('Shift');
    await key('keyup');
    await says(/Fn to talk/);
    await page.waitForTimeout(3_500);
    assert.match(await words(), /^Well, I don't wish to see it any more, observed Phebe\./, 'Fn again kept the words');
    assert.doesNotMatch(await sent.innerText(), /Phebe/, 'Fn again stopped the send');
    await shot('stopped');

    await hold();
    await says(/^Sending in \ds$/);
    await box.click();
    await says(/Paused while you type/);
    await shot('held');
    await says(/^Sending in \ds$/);
    assert.doesNotMatch(await sent.innerText(), /Phebe/);
    await sent.filter({ hasText: 'Phebe' }).waitFor();
    assert.equal(await words(), '');
    await says(/Fn to talk/);
    console.log(`${name}: sent once the countdown ran out`);
    await context.close();
  } finally {
    await browser.close();
  }
}
console.log('ok');
