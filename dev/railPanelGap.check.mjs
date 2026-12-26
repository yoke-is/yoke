// Headless check: beside the Agents panel, the chat's prompt rail keeps 34px from the panel's
// edge (its marks end about 27px before the resize handle), so pressing a mark never lands on the
// handle. The rail's line still meets the panel's shade (the panel reaches left under the gap).
//   python3 scripts/check-ui.py -- node dev/railPanelGap.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2 });
  await page.addInitScript(() => {
    Document.prototype.hasFocus = () => false;
  });
  await page.goto(`${process.env.YOKE_MOCK_URL}?people&mentioned&asks&prompts=30&relay=up&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('.rail-answer').first().waitFor();
  await page.locator('.pane-handle.for-panel').waitFor({ state: 'attached' });
  await page.waitForTimeout(1500);
  const m = await page.evaluate(() => {
    const box = (el) => el.getBoundingClientRect();
    const q = (s) => document.querySelector(s) ?? (() => { throw new Error(`missing ${s}`); })();
    const handle = box(q('.pane-handle.for-panel'));
    const line = box(q('.rail-line:not(.rail-answers)'));
    const marks = [...document.querySelectorAll('.rail-answer, .rail-line i')].map(box).filter((b) => b.width > 0);
    const panel = box(q('aside.panel'));
    if (!marks.length) throw new Error('the rail drew no marks to measure');
    return { handleLeft: handle.left, lineRight: line.right, marksRight: Math.max(...marks.map((b) => b.right)), panelLeft: panel.left };
  });
  console.log(JSON.stringify(m));
  await page.screenshot({ path: `${out}/rail-panel-gap${tag}.png`, clip: { x: 880, y: 160, width: 260, height: 560 } });
  const gap = m.handleLeft - m.marksRight;
  // The marks only need to stay clear of the handle; 20px leaves room for a pixel or two of styling.
  assert.ok(gap >= 20, `the rail's marks end ${gap.toFixed(1)}px from the agents panel's resize handle; want them well clear of it`);
  assert.ok(m.panelLeft <= m.lineRight + 0.5, `the panel's shade no longer reaches the rail's line (${m.panelLeft} > ${m.lineRight})`);
  console.log(`ok: ${gap.toFixed(1)}px between the rail's marks and the resize handle`);
} finally {
  await browser.close();
}
