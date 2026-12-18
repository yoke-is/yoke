// One vertical line between the chat and the Agents panel: the prompt rail's line sits on the chat's
// edge, the panel draws no divider of its own, and the line fades out as it reaches the message box
// instead of running on beside it.
//   python3 scripts/check-ui.py [--base origin/main] -- node dev/chatPanelLine.check.mjs [OUT_DIR]
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2];
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const width of [1440, 760]) {
    const page = await browser.newPage({ viewport: { width, height: 760 }, deviceScaleFactor: 2 });
    await page.goto(process.env.YOKE_MOCK_URL + '?hooli=1&signedin=1&silent=1&update=none');
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('aside.panel .agent').first().waitFor();
    await page.locator('.rail-line i.cur').waitFor({ state: 'attached' });
    await page.waitForTimeout(500);
    const g = await page.evaluate(() => {
      const box = (s) => document.querySelector(s).getBoundingClientRect();
      const line = box('.rail-line');
      return {
        panelBorder: getComputedStyle(document.querySelector('aside.panel')).borderLeftWidth,
        gap: box('aside.panel').x - line.right,
        x: line.x + line.width / 2,
        top: line.y,
        bottom: line.bottom,
        composerTop: box('.composer-wrap').y,
        mainBottom: box('main.chat').bottom,
      };
    });
    if (out) await page.screenshot({ path: `${out}/scrubber-fade-${width}${tag}.png`, clip: { x: g.x - Math.min(560, width / 2), y: Math.max(0, g.composerTop - 380), width: Math.min(900, width - (g.x - Math.min(560, width / 2))), height: Math.min(560, 760 - Math.max(0, g.composerTop - 380)) } });
    assert.equal(g.panelBorder, '0px', `${width}: the Agents panel draws its own divider`);
    assert.ok(g.gap >= 0 && g.gap <= 4, `${width}: the rail's line is ${g.gap}px from the panel, not on the chat's edge`);
    // How dark the line is at height y: the darkest of the few pixels across it.
    const shade = async (y) => {
      const png = await page.screenshot({ clip: { x: g.x - 2, y, width: 4, height: 1 }, scale: 'css' });
      return page.evaluate(async (b64) => {
        const img = new Image();
        img.src = `data:image/png;base64,${b64}`;
        await img.decode();
        const c = document.createElement('canvas');
        c.width = img.width; c.height = 1;
        const x = c.getContext('2d');
        x.drawImage(img, 0, 0);
        const d = x.getImageData(0, 0, img.width, 1).data;
        let min = 255;
        for (let i = 0; i < d.length; i += 4) min = Math.min(min, (d[i] + d[i + 1] + d[i + 2]) / 3);
        return min;
      }, png.toString('base64'));
    };
    // Away from the orange mark, which sits wherever the current prompt is.
    const cur = await page.locator('.rail-line i.cur').boundingBox();
    const clear = (y) => (cur && Math.abs(y - (cur.y + cur.height / 2)) < 12 ? y - 24 : y);
    const upper = await shade(clear(g.top + (g.bottom - g.top) * 0.3));
    const fading = await shade(g.bottom - 3);
    const beside = await shade(Math.min(g.mainBottom - 4, g.composerTop + 40));
    assert.ok(upper < 240, `${width}: the line shows above the message box (${upper})`);
    assert.ok(fading - upper > 8, `${width}: the line doesn't fade as it reaches the message box (${upper} up the thread, ${fading} at its end)`);
    assert.ok(beside > 250, `${width}: a line runs on beside the message box (${beside})`);
    assert.ok(Math.abs(g.bottom - g.composerTop) <= 24, `${width}: the line ends at ${g.bottom}, the message box starts at ${g.composerTop}`);
    await page.close();
  }
  console.log('ok: one line between the chat and the Agents panel, fading out at the message box');
} finally {
  await browser.close();
}
