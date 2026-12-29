// The words a release picture is checked for are the ones it shows: text, a field's value or hint and
// a list's chosen option, and nothing hidden, scrolled away or outside the picture. A task pill loses only its id.
// Run: python3 scripts/check-ui.py -- node dev/drawnText.check.mjs
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { drawnText, hideIds } from '../scripts/screenshots/release-features.mjs';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  await page.setContent(`<body style="margin:0">
    <p>plain text</p>
    <input value="a value"><input placeholder="a hint"><textarea>an area</textarea>
    <select><option>unchosen</option><option selected>chosen</option></select>
    <input type="password" value="secret">
    <p style="display:none">not drawn</p><p style="visibility:hidden">invisible</p>
    <div style="opacity:0"><p>see-through</p></div>
    <div style="height:20px;overflow:auto"><p style="margin:0;height:20px">in the list</p><p>scrolled away</p></div>
    <span class="task-id-pill"><button><span class="pill-id">task-42</span></button><span>P1</span></span>
    <p style="position:absolute;top:500px">below the picture</p>`);
  const clip = { x: 0, y: 0, width: 800, height: 300 };
  const shown = ['P1', 'a hint', 'a value', 'an area', 'chosen', 'in the list', 'plain text'];
  assert.deepEqual((await drawnText(page, clip)).sort(), [...shown, 'task-42'].sort());
  await hideIds(page);
  assert.deepEqual((await drawnText(page, clip)).sort(), shown);
} finally {
  await browser.close();
}
console.log('drawnText: ok');
