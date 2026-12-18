// The Agents panel's bottom shade, while more agents are below, is edged by a line that fades out
// before it reaches the chat's line on the left. The end shot shows both gone at the list's end.
//   python3 scripts/check-ui.py [--base origin/main] -- node dev/panelShadeLine.check.mjs [OUT_DIR]
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2];
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 640 }, deviceScaleFactor: 2 });
  await page.goto(process.env.YOKE_MOCK_URL + '?hooli=1&signedin=1&silent=1&update=none');
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('aside.panel .agent').first().waitFor();
  await page.locator('.rail-line i.cur').waitFor({ state: 'attached' });
  await page.waitForTimeout(800);
  const panel = page.locator('aside.panel');
  const overflows = await panel.evaluate((el) => el.scrollHeight > el.clientHeight + 40);
  assert.ok(overflows, 'the panel needs more agents than fit, to show its shade');
  const box = await panel.boundingBox();
  const shot = async (name) => {
    if (!out) return;
    await page.screenshot({ path: `${out}/${name}${tag}.png`, clip: { x: box.x - 80, y: box.y + box.height - 140, width: box.width + 80, height: 140 } });
  };
  await shot('panel-shade');
  // The line's pixels: one row 28-29 px above the panel's bottom, read off a screenshot.
  const pixels = async () => {
    const png = await page.screenshot({ clip: { x: box.x, y: box.y + box.height - 29, width: box.width - 12, height: 1 }, scale: 'css' });
    return page.evaluate(async (b64) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width; c.height = 1;
      const x = c.getContext('2d');
      x.drawImage(img, 0, 0);
      const d = x.getImageData(0, 0, img.width, 1).data;
      const lum = [];
      for (let i = 0; i < d.length; i += 4) lum.push((d[i] + d[i + 1] + d[i + 2]) / 3);
      return lum;
    }, png.toString('base64'));
  };
  await panel.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await page.waitForTimeout(300);
  await shot('panel-shade-end');
  await panel.evaluate((el) => { el.scrollTop = 0; });
  await page.waitForTimeout(300);
  const row = await pixels();
  const at = (x) => row[Math.min(row.length - 1, x)];
  const mid = at(Math.floor(row.length / 2));
  assert.ok(at(1) - mid > 12, `the line fades out before the chat's line: left ${at(1)}, middle ${mid}`);
  assert.ok(mid < 238, `the line shows across the panel: middle ${mid}`);
  console.log('ok: the panel shade is edged by a line that fades before the chat line');
} finally {
  await browser.close();
}
