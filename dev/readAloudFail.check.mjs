// Headless look at Speak when the audio output fails: the first reply is charged once and can't
// play, so the later reply waits instead of being charged too, and the notice says what happened.
//   python3 scripts/check-ui.py --base origin/main -- node dev/readAloudFail.check.mjs OUT_DIR
// check-ui sets SHOT_TAG (after, then before). Both runs take the picture, then assert, so the
// before run fails where main charges the second reply.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { record, seedThread } from './threadFixture.mjs';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await seedThread(page, ['fail0', 'fail1']);
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent&voice&signedin=1&update=none&tts=fail`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('[data-mode="speak"]').click();
  await page.locator('.vc-mute').waitFor();
  const log = (cmd) => page.evaluate((cmd) => window.__tts.filter(([c]) => c === cmd).length, cmd);
  // The two questions waiting in the open chat are answered, one after the other.
  await page.locator('.thread [data-msg^="fail1"]').first().waitFor({ state: 'attached' });
  for (const [i, text] of ['First reply, read aloud.', 'Second reply, waiting its turn.'].entries()) {
    await record(page, { type: 'reply', id: `fail${i}`, at: Date.now(), file: `fail${i}.md`, seq: null, is_final: true, text });
  }
  const notice = page.locator('.speak-refusal');
  await notice.waitFor({ timeout: 10_000 }).catch(() => {});
  // Long enough for a second reply to be charged and fail if the queue went on.
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${out}/read-aloud-fail-${tag}.png` });
  const charges = await log('tts_charge');
  console.log(`${tag}: ${charges} charge(s), notice: ${(await notice.count()) ? await notice.innerText() : 'none'}`);
  assert.equal(charges, 1, 'only the reply that failed is charged');
  assert.match(await notice.innerText(), /Last playback attempt: Couldn't read this reply aloud\. New replies wait until Listen plays one or Speak is chosen again\./);
  assert.deepEqual(errors, []);
  console.log('read-aloud failure check passed');
} finally {
  await browser.close();
}
