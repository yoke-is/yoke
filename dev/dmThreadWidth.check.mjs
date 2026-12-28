// python3 scripts/check-ui.py -- node dev/dmThreadWidth.check.mjs OUT_DIR
// A direct message open beside the chat in a 900px window used to leave the thread's text column
// about 120px wide, one word per line. When the chat is too narrow for the channels list and a
// 400px thread side by side, the list runs above the thread instead, so the thread keeps a
// readable column. In a wide window the list stays beside the thread. Chromium and WebKit.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Use check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';

const mockUrl = new URL(process.env.YOKE_MOCK_URL);
mockUrl.search = 'signedin=1&silent=1&update=none&relay=up&people&dms';

async function measure(page) {
  return page.evaluate(() => {
    const box = (sel) => { const e = document.querySelector(sel); if (!e) return null; const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width }; };
    return { channels: box('main.chat .thread-box > .channels'), thread: box('main.chat .thread'), col: box('main.chat .thread .col') };
  });
}

for (const kind of [chromium, webkit]) {
  const browser = await kind.launch({ headless: true });
  try {
    for (const width of [900, 1280]) {
      const page = await browser.newPage({ viewport: { width, height: 820 }, deviceScaleFactor: 2, colorScheme: 'light' });
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.route('**/*', (route) => (new URL(route.request().url()).origin === mockUrl.origin ? route.continue() : route.abort()));
      await page.goto(mockUrl.href);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      await page.locator('main.chat .thread .col').first().waitFor();
      await page.locator('main.chat .thread-box > .channels').waitFor();
      await page.evaluate(async () => { const { openDm } = await import('/src/dm.ts'); openDm('01SEEDLOCAL', 'm0'); });
      await page.locator('aside.dm-panel').waitFor();
      await page.waitForTimeout(300);
      const m = await measure(page);
      const name = `${kind.name()} ${width}px`;
      console.log(name, JSON.stringify({ channels: m.channels, col: m.col?.width }));
      if (width === 900) {
        assert.ok(m.channels.bottom <= m.thread.top + 1, `${name}: the channels list runs above the thread`);
        assert.ok(m.col.width >= 240, `${name}: the thread's text column is ${m.col.width}px, under 240px`);
      } else {
        assert.ok(m.channels.right <= m.thread.left + 1, `${name}: the channels list stays beside the thread`);
        assert.ok(m.col.width >= 300, `${name}: the thread's text column is ${m.col.width}px, under 300px`);
      }
      await page.screenshot({ path: join(output, `dm-thread-width-${kind.name()}-${width}${tag}.png`) });
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally {
    await browser.close();
  }
}
console.log('ok');
