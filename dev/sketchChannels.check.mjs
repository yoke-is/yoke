// Headless check, in Chromium and WebKit, that an open sketch and a channel list above a narrow
// thread share a short window: every channel's waiting mark stays in view, and the sketch keeps
// room to draw and for Save as draft to take a click, with four channels and a reply quote open too.
//   python3 scripts/check-ui.py --timeout 600 -- node dev/sketchChannels.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { openReplies } from './threadFixture.mjs';

const out = process.argv[2] ?? '.';
await mkdir(out, { recursive: true });
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';

/** Open a sketch: Sketch on an image (a reply quote opens with it), or the composer's canvas button in Launch. */
async function sketching(browser, width, height, how) {
  const page = await browser.newPage({ viewport: { width, height } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?${how === 'annotate' ? 'media&demochannels&channelagents' : 'asks&demochannels'}`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  if (how === 'annotate') {
    await openReplies(page, 'Option A');
    const media = page.locator('.message-media', { has: page.locator('img[alt="Option A"]') }).first();
    await media.waitFor();
    await media.locator('img').hover();
    await media.getByRole('button', { name: 'Sketch' }).click();
  } else {
    await page.locator('.channels li', { hasText: 'Launch' }).first().click();
    await page.locator('[aria-label="Draw on a canvas"]').click();
  }
  await page.locator('.inline-sketch .excalidraw').waitFor({ timeout: 20000 });
  await page.getByRole('button', { name: 'Collapse sketch back above the message box' }).click();
  await page.waitForTimeout(800);
  return { page, errors };
}

/** Whether a click at the centre of `sel`'s first match would land on it, inside its clipping box `within`. */
const reachable = (page, sel, within) => page.locator(sel).first().evaluate((el, within) => {
  const r = el.getBoundingClientRect();
  const box = within ? el.closest(within).getBoundingClientRect() : { top: -Infinity, bottom: Infinity, left: -Infinity, right: Infinity };
  if (!r.height || r.top < box.top - 1 || r.bottom > box.bottom + 1 || r.left < box.left - 1 || r.right > box.right + 1) return false;
  const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
  return !!hit && (hit === el || el.contains(hit));
}, within);

for (const [name, type] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await type.launch({ headless: true, ...(name === 'chromium' && process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  try {
    // A question waits in General while the person sketches in Launch: its mark stays shown, at the
    // heights a folded list once hid it at, and above them.
    for (const height of [480, 520, 639, 640, 860]) {
      const label = `${name} 760x${height}`;
      const { page, errors } = await sketching(browser, 760, height, 'canvas');
      assert.ok(await reachable(page, '.thread-box > .channels .channel-waiting', '.channels'), `${label}: General's waiting mark is in view`);
      assert.ok(await reachable(page, '.inline-sketch button:has-text("draft")'), `${label}: Save as draft takes a click`);
      if (height === 520) await page.screenshot({ path: `${out}/${name}-sketch-channels-waiting${tag}.png` });
      assert.deepEqual(errors, []);
      await page.close();
    }
    // An annotated image and its reply quote, in the image's thread: a person can pick a tool and draw
    // below a few lines of the thread, down to the smallest window.
    for (const height of [520, 560, 639, 640, 700, 860]) {
      const label = `${name} 760x${height}`;
      const { page, errors } = await sketching(browser, 760, height, 'annotate');
      const slot = await page.locator('.sketch-slot').evaluate((el) => el.getBoundingClientRect().height);
      assert.ok(slot >= 60, `${label}: the sketch's slot keeps room to draw, got ${slot}px`);
      const hint = await page.locator('.thread-panel .send-key-hint').evaluate((el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, box: el.parentElement.querySelector('.vc-box').getBoundingClientRect().bottom }; });
      assert.ok(hint.bottom > hint.top && hint.top >= hint.box - 0.5 && hint.bottom <= height, `${label}: the line naming the send key shows whole under the box: ${JSON.stringify(hint)}`);
      await page.locator('.sketch-slot').evaluate((el) => { el.scrollTop = 0; });
      assert.ok(await reachable(page, '.inline-sketch button:has-text("draft")'), `${label}: Save as draft takes a click`);
      const few = height > 540 ? 60 : 24;
      assert.ok(await page.locator('.thread-list').evaluate((el, few) => el.clientHeight >= few, few), `${label}: the thread keeps a few lines`);
      assert.ok(await reachable(page, '.thread-panel .reply-quote button.reply-cancel', '.ref-slot'), `${label}: the quote's Cancel takes a click`);
      if (height <= 560 || height === 640) await page.screenshot({ path: `${out}/${name}-sketch-channels-${height}${tag}.png` });
      const tool = '.inline-sketch label:has([data-testid="toolbar-rectangle"])';
      assert.ok(await reachable(page, tool, '.sketch-slot'), `${label}: a drawing tool takes a click`);
      await page.locator(tool).click();
      // Where the canvas itself is on top, between its floating bars.
      const start = await page.locator('.inline-sketch-editor canvas.interactive').evaluate((el) => {
        const r = el.getBoundingClientRect(), x = r.x + r.width / 2, open = (y) => document.elementFromPoint(x, y) === el;
        for (let y = Math.ceil(r.top); y < r.bottom; y++) if (open(y) && open(y + 4) && open(y + 8)) return { x, y: y + 4 };
        return null;
      });
      assert.ok(start, `${label}: the canvas shows room to draw`);
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      await page.mouse.move(start.x + 60, start.y + 30, { steps: 10 });
      await page.mouse.up();
      await page.locator('.inline-sketch [aria-label="Undo"]:enabled').waitFor({ timeout: 5000 }).catch(() => assert.fail(`${label}: a rectangle is drawn`));
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally {
    await browser.close();
  }
}
console.log('ok');
