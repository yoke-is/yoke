// Headless check of a recording made in another app and dropped on the chat, in the mock: it is
// added to the Library, named in the message box, sent as a pill, and plays in the Library.
//   python3 scripts/check-ui.py -- node dev/recordingDrop.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?library=demo`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const box = page.locator('.vc-box .vc-text');
  await box.waitFor();

  const drop = async (on, name) => {
    const data = await page.evaluateHandle((name) => {
      // A tenth of a second of silence, as a WAV.
      const bytes = new Uint8Array(44 + 1600);
      const view = new DataView(bytes.buffer);
      const word = (at, s) => [...s].forEach((c, i) => (bytes[at + i] = c.charCodeAt(0)));
      word(0, 'RIFF'); view.setUint32(4, 36 + 1600, true); word(8, 'WAVEfmt ');
      view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
      view.setUint32(24, 8000, true); view.setUint32(28, 16000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
      word(36, 'data'); view.setUint32(40, 1600, true);
      const t = new DataTransfer();
      t.items.add(new File([bytes], name, { type: 'audio/wav' }));
      return t;
    }, name);
    await page.locator(on).first().dispatchEvent('dragover', { dataTransfer: data });
    await page.locator(on).first().dispatchEvent('drop', { dataTransfer: data });
  };
  await drop('main.chat .thread-box', 'Interview.wav');
  await page.getByRole('status').filter({ hasText: 'Added Interview.wav to the Library.' }).waitFor();
  assert.match(await box.evaluate((el) => el.value), /^lib-[0-9A-HJKMNP-TV-Z]{26} $/);
  await page.screenshot({ path: `${out}/1-dropped-on-chat.png` });
  await drop('.vc-box .vc-text', 'Second.wav');
  await page.getByRole('status').filter({ hasText: 'Added Second.wav to the Library.' }).waitFor();
  assert.match(await box.evaluate((el) => el.value), /^lib-\S{26} lib-\S{26} $/);

  await box.press('End');
  await box.type('what did they ask for?');
  await box.press('Enter');
  const pill = page.locator('.msg .lib-pill', { hasText: 'Interview.wav' }).last();
  await pill.waitFor();
  await page.screenshot({ path: `${out}/2-sent.png` });
  await pill.click();
  const card = page.locator('main.library .lib-item', { hasText: 'Interview.wav' });
  await card.waitFor();
  assert.equal(await card.count(), 1);
  assert.equal(await page.locator('main.library .lib-item', { hasText: 'Second.wav' }).count(), 1);
  await page.screenshot({ path: `${out}/3-in-library.png` });
  assert.deepEqual(errors, []);
  console.log('recordingDrop: ok');
} finally {
  await browser.close();
}
