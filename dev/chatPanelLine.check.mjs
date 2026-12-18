// One vertical line between the chat and the Agents panel: the prompt rail's line sits on the chat's
// edge and carries on down past the message box, and the panel draws no divider of its own.
//   python3 scripts/check-ui.py -- node dev/chatPanelLine.check.mjs [OUT_DIR]
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2];
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}) });
try {
  for (const width of [1440, 760]) {
    const page = await browser.newPage({ viewport: { width, height: 760 }, deviceScaleFactor: 2 });
    await page.goto(process.env.YOKE_MOCK_URL + '?hooli=1&signedin=1&silent=1&update=none');
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('aside.panel .agent').first().waitFor();
    await page.locator('.rail-line i.cur').waitFor({ state: 'attached' });
    const g = await page.evaluate(() => {
      const box = (s) => document.querySelector(s).getBoundingClientRect();
      const main = getComputedStyle(document.querySelector('main.chat'));
      const m = box('main.chat');
      // The carry-on line's box, from values that read "2px calc(100% - 37px)" and "calc(100% - 4px)".
      const px = (v) => parseFloat(v.match(/(-?[\d.]+)px\)?$/)?.[1] ?? 'NaN');
      const [sizeX, sizeY] = main.backgroundSize.split(/ (?![^(]*\))/);
      const w = parseFloat(sizeX);
      const h = sizeY?.startsWith('calc(100% - ') ? m.height - px(sizeY) : parseFloat(sizeY ?? 'NaN');
      const inset = main.backgroundPositionX.startsWith('calc(100% - ') ? px(main.backgroundPositionX) : NaN;
      return {
        panelBorder: getComputedStyle(document.querySelector('aside.panel')).borderLeftWidth,
        gap: box('aside.panel').x - box('.rail-line').right,
        rail: [box('.rail-line').x, box('.rail-line').right],
        carried: [m.right - inset - w, m.right - inset],
        carriedTop: m.bottom - h,
        threadTop: box('.thread-box').y,
        threadBottom: box('.thread-box').bottom,
        mainBottom: m.bottom,
        mainLine: main.backgroundImage,
        bottomAt: main.backgroundPositionY,
      };
    });
    assert.equal(g.panelBorder, '0px', `${width}: the Agents panel draws its own divider`);
    assert.ok(g.gap >= 0 && g.gap <= 4, `${width}: the rail's line is ${g.gap}px from the panel, not on the chat's edge`);
    assert.ok(g.threadBottom < g.mainBottom, `${width}: nothing below the thread to carry the line past`);
    assert.match(g.mainLine, /linear-gradient/, `${width}: the line doesn't run on past the message box`);
    // One line, not two segments that miss: the carry-on line is where the rail's is, from the top
    // of the thread to the bottom of the window.
    assert.deepEqual(g.carried.map(Math.round), g.rail.map(Math.round), `${width}: the line below the thread is at ${g.carried}, the rail's at ${g.rail}`);
    assert.ok(Math.abs(g.carriedTop - g.threadTop) <= 1, `${width}: the line starts at ${g.carriedTop}, the thread at ${g.threadTop}`);
    assert.match(g.bottomAt, /^(100%|bottom 0px|calc\(100% \+ 0px\))$/, `${width}: the line stops short of the bottom (${g.bottomAt})`);
    if (out) await page.screenshot({ path: `${out}/chat-panel-line-${width}.png` });
    await page.close();
  }
  console.log('ok: one line between the chat and the Agents panel');
} finally {
  await browser.close();
}
