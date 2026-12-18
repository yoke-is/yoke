// One vertical line between the chat and the Agents panel: the prompt rail's line sits on the chat's
// edge and the panel draws no divider of its own. The line fades out a little way down beside the
// message box; below it, after a white gap, the panel's bottom shade fades up in the same column,
// reaching left under the line, with no line of its own.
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
        // The panel's column starts where its negative margin pulls it back from.
        gap: box('aside.panel').x - parseFloat(getComputedStyle(document.querySelector('aside.panel')).marginLeft) - line.right,
        reach: line.x - box('aside.panel').x,
        x: line.x + line.width / 2,
        top: line.y,
        bottom: line.bottom,
        composerTop: box('.composer-wrap').y,
        mainBottom: box('main.chat').bottom,
        panelInner: box('aside.panel').x + 24,
      };
    });
    if (out) await page.screenshot({ path: `${out}/scrubber-fade-${width}${tag}.png`, clip: { x: g.x - Math.min(560, width / 2), y: Math.max(0, g.composerTop - 380), width: Math.min(900, width - (g.x - Math.min(560, width / 2))), height: Math.min(560, 760 - Math.max(0, g.composerTop - 380)) } });
    assert.equal(g.panelBorder, '0px', `${width}: the Agents panel draws its own divider`);
    assert.ok(g.gap >= 0 && g.gap <= 4, `${width}: the rail's line is ${g.gap}px from the panel, not on the chat's edge`);
    assert.ok(g.reach >= 0, `${width}: the panel starts ${-g.reach}px right of the line, so its shade can't reach under it`);
    // How dark the line is at height y: the darkest of the few pixels across it.
    const shade = async (y, x = g.x) => {
      const png = await page.screenshot({ clip: { x: x - 2, y, width: 4, height: 1 }, scale: 'css' });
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
    assert.ok(upper < 240, `${width}: the line shows above the message box (${upper})`);
    assert.ok(fading - upper > 8, `${width}: the line doesn't fade out at its end (${upper} up the thread, ${fading} at its end)`);
    assert.ok(g.bottom - g.composerTop >= 16 && g.bottom - g.composerTop <= 40, `${width}: the line ends ${g.bottom - g.composerTop}px below the message box's top, not a little way past it`);
    // Down the line's column from the line's end to the bottom: white space, then the shade
    // darkening steadily to the bottom edge. A step darker than the row below is a drawn line.
    const column = [];
    for (let y = Math.ceil(g.bottom) + 1; y < g.mainBottom - 1; y += 2) column.push([y, await shade(y)]);
    const firstShaded = column.findIndex(([, v]) => v < 253);
    assert.ok(firstShaded > 0, `${width}: no shade under the line at the bottom`);
    const gap = column[firstShaded][0] - g.bottom;
    assert.ok(gap >= 16, `${width}: only ${gap}px of white between the line's end and the shade under it`);
    for (let i = firstShaded + 1; i < column.length; i++) {
      assert.ok(column[i][1] <= column[i - 1][1] + 2, `${width}: the shade under the line has an edge at ${column[i - 1][0]}px (${column[i - 1][1]}, then ${column[i][1]})`);
    }
    const bottom = column[column.length - 1][1];
    assert.ok(bottom < 240, `${width}: the shade under the line is too faint at the bottom (${bottom})`);
    const inPanel = await shade(column[column.length - 1][0], g.panelInner);
    assert.ok(Math.abs(bottom - inPanel) <= 3, `${width}: the shade under the line (${bottom}) doesn't match the panel's (${inPanel})`);
    await page.close();
  }
  console.log('ok: the line fades down, then after a white gap the panel shade fades up under it');
} finally {
  await browser.close();
}
