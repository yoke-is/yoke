// Headless check, in Chromium and WebKit, that the composer's @ menu stays on top of an open inline
// sketch: each mention row that lies over the canvas is what a click there lands on, and a real
// mouse click on one picks it. Expanded over the window, the sketch covers the message box and its
// menu by design, and typing can't reach the box; collapsed, the menu is on top again.
//   python3 scripts/check-ui.py --timeout 300 -- node dev/sketchMentions.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openReplies } from './threadFixture.mjs';

const out = process.argv[2] ?? '.';

async function run(name, browser) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?media`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await openReplies(page, 'Option A');
  const media = page.locator('.message-media', { has: page.locator('img[alt="Option A"]') }).first();
  await media.waitFor();
  await media.locator('img').hover();
  await media.getByRole('button', { name: 'Annotate' }).click();
  await page.locator('.inline-sketch .excalidraw').waitFor({ timeout: 20000 });
  await page.getByRole('button', { name: 'Collapse sketch back above the message box' }).click();
  await page.waitForTimeout(1000);

  const text = page.locator('.vc-box .vc-text');
  await text.click();
  await text.pressSequentially('@');
  await page.locator('.mentions [role="option"]').first().waitFor();
  await page.waitForTimeout(300);

  // Rows whose centre lies over the sketch's canvas, and what a click at that centre would land on.
  const rowsOverCanvas = () => page.evaluate(() => {
    const canvas = document.querySelector('.inline-sketch-editor').getBoundingClientRect();
    return [...document.querySelectorAll('.mentions [role="option"]')].flatMap((row, i) => {
      const r = row.getBoundingClientRect();
      const x = r.x + r.width / 2;
      const y = r.y + r.height / 2;
      if (x < canvas.left || x > canvas.right || y < canvas.top || y > canvas.bottom) return [];
      const hit = document.elementFromPoint(x, y);
      return [{ i, x, y, label: row.querySelector('b')?.textContent ?? row.textContent, reached: !!hit && row.contains(hit), hit: hit ? `${hit.tagName.toLowerCase()}.${hit.className}` : 'none' }];
    });
  });
  const rows = await rowsOverCanvas();
  await page.screenshot({ path: join(out, `${name}-sketch-mentions.png`) });
  assert.ok(rows.length >= 3, `${name}: at least 3 mention rows lie over the canvas, got ${rows.length}`);
  for (const r of rows) assert.ok(r.reached, `${name}: row ${r.i} "${r.label}" over the canvas is covered by ${r.hit}`);

  // A real click (hit-tested, unlike a dispatched event) on a row over the canvas picks it.
  const pick = rows[Math.floor(rows.length / 2)];
  await page.mouse.click(pick.x, pick.y);
  await page.locator('.mentions').waitFor({ state: 'hidden', timeout: 3000 });
  const composer = await page.locator('.thread-panel .composer-wrap').innerText();
  assert.ok(composer.includes(pick.label), `${name}: picking "${pick.label}" puts it in the composer, got ${JSON.stringify(composer.slice(0, 200))}`);
  assert.equal(await page.locator('.inline-sketch').count(), 1, `${name}: the sketch stays open`);

  // Expanded with the menu left open: nothing of the box or the menu can be clicked or typed into.
  await text.click();
  await text.pressSequentially(' @');
  await page.locator('.mentions [role="option"]').first().waitFor();
  const before = await text.innerText();
  await page.getByRole('button', { name: 'Expand sketch to the whole window' }).click();
  await page.waitForTimeout(500);
  const exposed = await page.evaluate(() => [...document.querySelectorAll('.vc-box .vc-text, .mentions [role="option"]')].flatMap((el) => {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return [];
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return hit?.closest('.inline-sketch.expanded') ? [] : [el.className || el.textContent];
  }));
  assert.deepEqual(exposed, [], `${name}: the expanded sketch covers the message box and its menu`);
  // Typed right after the click: WebKit doesn't focus a clicked button, so the box could still have the caret.
  await page.keyboard.type('@');
  assert.equal(await text.innerText(), before, `${name}: typing right after expanding doesn't reach the covered box`);
  await text.evaluate((el) => el.focus());
  assert.ok(await page.evaluate(() => !!document.activeElement?.closest('.inline-sketch.expanded')), `${name}: focus sent to the covered box comes back to the sketch`);
  await page.keyboard.type('@');
  assert.equal(await text.innerText(), before, `${name}: typing doesn't reach the covered box`);
  await page.screenshot({ path: join(out, `${name}-sketch-mentions-expanded.png`) });

  await page.getByRole('button', { name: 'Collapse sketch back above the message box' }).click();
  await text.click();
  await text.press('End');
  await text.pressSequentially(' @');
  await page.locator('.mentions [role="option"]').first().waitFor();
  await page.waitForTimeout(300);
  const again = await rowsOverCanvas();
  assert.ok(again.length >= 3 && again.every((row) => row.reached), `${name}: after collapsing, the menu is on top again: ${JSON.stringify(again)}`);
  assert.deepEqual(errors, []);
  console.log(`${name}: ${rows.length} rows over the canvas reached; picked "${pick.label}"`);
  await page.close();
}

for (const [name, type] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await type.launch({ headless: true, ...(name === 'chromium' && process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  try { await run(name, browser); } finally { await browser.close(); }
}
console.log('sketch mentions check passed');
