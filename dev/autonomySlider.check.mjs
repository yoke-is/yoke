// Headless check, in WebKit (the app's engine) and Chromium: the autonomy slider's handle is drawn in the app's amber
// (#FFB200) at every level, on a track still filled with ink up to it.
//   python3 scripts/check-ui.py -- node dev/autonomySlider.check.mjs   (SHOT_DIR for the shots)
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { openSettings } from './settings.mjs';

const out = process.env.SHOT_DIR;
const tag = process.env.SHOT_TAG ?? 'after';
const near = (pixel, want) => pixel.every((v, i) => Math.abs(v - want[i]) <= 12);

for (const type of [webkit, chromium]) {
  const browser = await type.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(process.env.YOKE_MOCK_URL);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await openSettings(page);
    const slider = page.getByRole('slider', { name: 'How autonomous should Yoke be?' });
    await slider.waitFor();
    assert.equal(await slider.evaluate((el) => getComputedStyle(el).borderTopWidth), '0px', `${type.name()}: no box around the slider`);
    for (const level of [0, 2, 4]) {
      await slider.evaluate((el, v) => { el.value = String(v); el.dispatchEvent(new Event('input', { bubbles: true })); }, level);
      if (out) await page.locator('section.autonomy').screenshot({ path: `${out}/${tag}-${type.name()}-${level}.png` });
      const shot = (await slider.screenshot()).toString('base64');
      // The middle row of the slider as drawn, left to right.
      const row = await page.evaluate(async (data) => {
        const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
        const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        const canvas = new OffscreenCanvas(image.width, image.height);
        const context = canvas.getContext('2d');
        context.drawImage(image, 0, 0);
        const { data: px } = context.getImageData(0, Math.floor(image.height / 2), image.width, 1);
        return Array.from({ length: image.width }, (_, x) => [px[x * 4], px[x * 4 + 1], px[x * 4 + 2]]);
      }, shot);
      const amber = row.flatMap((p, x) => (near(p, [255, 178, 0]) ? [x] : []));
      const where = `${type.name()} at level ${level}`;
      assert.ok(amber.length >= 12, `${where}: ${amber.length} amber pixels across the handle`);
      const middle = (amber[0] + amber.at(-1)) / 2 / row.length;
      assert.ok(Math.abs(middle - level / 4) < 0.05, `${where}: the handle is at ${middle.toFixed(2)} of the track`);
      if (level) assert.ok(near(row[Math.floor(amber[0] / 2)], [21, 20, 15]), `${where}: the track before the handle is ink`);
      if (level < 4) assert.ok(!near(row[Math.floor((amber.at(-1) + row.length) / 2)], [21, 20, 15]), `${where}: the track after the handle isn't filled`);
    }
    console.log(`${type.name()} ok`);
  } finally {
    await browser.close();
  }
}
