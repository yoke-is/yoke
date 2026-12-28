// One vertical line between the chat and the Agents panel: the prompt rail's line sits 34px in from the panel's
// edge and the panel draws no divider of its own. The line is gone by the top of the rail's lowest
// mark near the end of the chat (a red one for a question waiting on you included), which stands below it on its own; below
// that, after a white gap, the panel's bottom shade fades up in the same column, reaching left under
// the line, with no line of its own, and the two never meet.
//   python3 scripts/check-ui.py [--base origin/main] -- node dev/chatPanelLine.check.mjs [OUT_DIR]
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2];
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  // The tall window fits the whole agent list, so the panel's end-of-list cover is in view.
  // With asks, a question waits on you: its red mark is the rail's lowest.
  for (const [width, height, extra = ''] of [[1440, 760], [760, 760], [1440, 1500], [1440, 760, '&asks=1']]) {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 2 });
    await page.goto(process.env.YOKE_MOCK_URL + '?hooli=1&signedin=1&silent=1&update=none' + extra);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('aside.panel .agent').first().waitFor();
    await page.locator('.rail-line i.cur').waitFor({ state: 'attached' });
    if (extra) await page.locator('.rail-answer').first().waitFor({ state: 'attached' });
    await page.waitForTimeout(500);
    const g = await page.evaluate(() => {
      const box = (s) => document.querySelector(s).getBoundingClientRect();
      const line = box('.rail-line:not(.rail-answers)');
      return {
        panelBorder: getComputedStyle(document.querySelector('aside.panel')).borderLeftWidth,
        // The panel's column starts where its negative margin pulls it back from.
        gap: box('aside.panel').x - parseFloat(getComputedStyle(document.querySelector('aside.panel')).marginLeft) - line.right,
        reach: line.x - box('aside.panel').x,
        x: line.x + line.width / 2,
        top: line.y,
        bottom: line.bottom,
        // Where the line is drawn to: the rail sets it at its lowest mark's top.
        end: (() => { const v = getComputedStyle(document.querySelector('.rail-line:not(.rail-answers)')).getPropertyValue('--rail-end').trim(); return v ? line.y + parseFloat(v) : line.bottom; })(),
        // The marks that show at rest: the current prompt's dot and the answer bars.
        marks: [...document.querySelectorAll('.rail-line i.cur, .rail-answer')].map((m) => { const b = m.getBoundingClientRect(); const mid = b.y + b.height / 2, half = m.classList.contains('rail-answer') ? 1.5 : b.height / 2; return [mid - half, mid + half]; }),
        composerTop: box('.composer-wrap').y,
        chatEnd: box('.thread').bottom,
        mainBottom: box('main.chat').bottom,
        panelInner: box('aside.panel').x + 24,
        // In a narrow window the message box reaches over the line's column.
        messageBox: (() => { const b = box('.vc-box'); return b.right > line.x ? [b.y, b.bottom] : null; })(),
        // The whole list fits, so its end is in view and nothing below needs a shade.
        fits: (() => { const p = document.querySelector('aside.panel'); return p.scrollHeight <= p.clientHeight + 1; })(),
      };
    });
    if (out) await page.screenshot({ path: `${out}/scrubber-fade-${width}x${height}${extra ? '-asks' : ''}${tag}.png`, clip: { x: g.x - Math.min(560, width / 2), y: Math.max(0, g.composerTop - 380), width: Math.min(900, width - (g.x - Math.min(560, width / 2))), height: Math.min(560, height - Math.max(0, g.composerTop - 380)) } });
    assert.equal(g.panelBorder, '0px', `${width}x${height}: the Agents panel draws its own divider`);
    assert.ok(Math.abs(g.gap - 34) <= 1, `${width}x${height}: the rail's line is ${g.gap}px from the panel, not 34px`);
    assert.ok(g.reach >= 0, `${width}x${height}: the panel starts ${-g.reach}px right of the line, so its shade can't reach under it`);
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
    const upper = await shade(clear(g.top + (g.end - g.top) * 0.3));
    const fading = await shade(g.end - 3);
    assert.ok(g.marks.length > 0, `${width}x${height}: no mark shows on the rail`);
    assert.ok(upper < 240, `${width}x${height}: the line shows up the thread (${upper})`);
    assert.ok(fading - upper > 8, `${width}x${height}: the line doesn't fade out at its end (${upper} up the thread, ${fading} at its end)`);
    const lowest = Math.max(...g.marks.map(([t]) => t));
    // A mark far up a chat that ends early doesn't stop the line (dev/railShortChat.check.mjs).
    if (g.chatEnd - lowest <= 72) {
      assert.ok(g.end <= lowest + 0.5, `${width}x${height}: the line runs ${g.end - lowest}px past the top of the rail's lowest mark`);
      assert.ok(g.end <= g.composerTop, `${width}x${height}: the line runs beside the message box`);
    } else assert.ok(g.end >= g.chatEnd, `${width}x${height}: the line stops ${g.chatEnd - g.end}px above the end of the chat`);
    // Down the line's column from the line's end to the bottom, past the marks: white space, then the
    // shade darkening steadily to the bottom edge. A step darker than the row below is a drawn line.
    const onMark = (y) => g.marks.some(([t, b]) => y >= t - 3 && y <= b + 3);
    const onMessageBox = (y) => g.messageBox && y >= g.messageBox[0] - 3 && y <= g.messageBox[1] + 3;
    const column = [];
    for (let y = Math.ceil(g.end) + 1; y < g.mainBottom - 1; y += 2) if (!onMark(y) && !onMessageBox(y)) column.push([y, await shade(y)]);
    if (g.fits) {
      // Nothing below to point at: no shade in the panel, nor in its reach under the line.
      const darkest = Math.min(...column.map(([, v]) => v));
      const inPanelEnd = await shade(column[column.length - 1][0], g.panelInner);
      assert.ok(darkest >= 253 && inPanelEnd >= 253, `${width}x${height}: a shade shows though the whole list fits (${darkest} under the line, ${inPanelEnd} in the panel)`);
    } else {
      const firstShaded = column.findIndex(([, v]) => v < 253);
      assert.ok(firstShaded > 0, `${width}x${height}: no shade under the line at the bottom`);
      const gap = column[firstShaded][0] - g.end;
      assert.ok(gap >= 16, `${width}x${height}: only ${gap}px of white between the line's end and the shade under it`);
      for (let i = firstShaded + 1; i < column.length; i++) {
        assert.ok(column[i][1] <= column[i - 1][1] + 2, `${width}x${height}: the shade under the line has an edge at ${column[i - 1][0]}px (${column[i - 1][1]}, then ${column[i][1]})`);
      }
      const bottom = column[column.length - 1][1];
      assert.ok(bottom < 240, `${width}x${height}: the shade under the line is too faint at the bottom (${bottom})`);
      const inPanel = await shade(column[column.length - 1][0], g.panelInner);
      assert.ok(Math.abs(bottom - inPanel) <= 3, `${width}x${height}: the shade under the line (${bottom}) doesn't match the panel's (${inPanel})`);
    }
    // The panel reaches under the line, but the rail still takes the pointer there.
    const hit = await page.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest('.rail'), { x: g.x, y: clear(g.top + (g.end - g.top) * 0.5) });
    assert.ok(hit, `${width}x${height}: the panel's reach covers the rail, so the pointer can't reach it`);
    await page.close();
  }
  console.log('ok: the line fades down, then after a white gap the panel shade fades up under it');
} finally {
  await browser.close();
}
