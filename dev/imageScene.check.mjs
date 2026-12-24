// The release scene of an image's feedback buttons shows the loaded image and holds up when the chat
// replaces its message. A message whose image is still loading is drawn with an empty box, and the
// redraw after it has loaded puts a new element in its place, so a mark on the first one is lost
// ("The element frame() marked is gone"). On a busy Mac that lands while the scene is captured. Here
// it happens every time: the image loads late, and the message is replaced as the scene returns.
// Run: python3 scripts/check-ui.py -- node dev/imageScene.check.mjs
import { chromium } from 'playwright-core';
import { SCENES } from '../scripts/screenshots/release-scenes.mjs';
import { measured, ready, sceneClip } from '../scripts/screenshots/release-features.mjs';
if (!process.env.YOKE_MOCK_URL) throw Error('Set YOKE_MOCK_URL');
const id = 'image-feedback', scene = SCENES[id];
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}) });

async function run(lateMs, replaced) {
  // As release-features.mjs opens each scene.
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 2, reducedMotion: 'reduce', timezoneId: 'UTC' });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  try {
    await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&silent=1&update=none&${scene.query}`);
    await page.locator('html[data-mock-ready] .window').waitFor();
    await page.evaluate((ms) => {
      const ipc = window.__TAURI_INTERNALS__, mock = ipc.invoke.bind(ipc);
      ipc.invoke = async (cmd, ...rest) => {
        if (cmd === 'chat_image') await new Promise((r) => setTimeout(r, ms));
        return mock(cmd, ...rest);
      };
    }, lateMs);
    const { selector, pad = 16 } = await scene.run({ page });
    if (replaced) await page.evaluate(() => {
      for (const msg of document.querySelectorAll('main.chat .msg:has(.image-feedback)')) {
        const next = msg.cloneNode(true);
        for (const el of next.querySelectorAll('[data-release-frame]')) el.removeAttribute('data-release-frame');
        msg.replaceWith(next);
      }
    });
    await ready(page, selector, scene.steps);
    await measured(page, scene.steps, await sceneClip(page, id, selector, pad));
    const seen = await page.locator(selector).evaluateAll((all) => all.map((el) => ({
      loading: !!el.querySelector('.message-image.loading'),
      toolbar: getComputedStyle(el.querySelector('.image-tools')).opacity,
    })));
    if (JSON.stringify(seen) !== '[{"loading":false,"toolbar":"1"}]') throw Error(`the picture should hold one loaded image with its toolbar showing, not ${JSON.stringify(seen)}`);
  } finally {
    await context.close();
  }
}

const cases = [[0, false], [0, true], [1500, false], [1500, true]];
try {
  const results = await Promise.allSettled(cases.map((c) => run(...c)));
  const failed = results.flatMap((r, i) => (r.status === 'rejected' ? [`image after ${cases[i][0]} ms${cases[i][1] ? ', message replaced' : ''}: ${r.reason.message.split('\n')[0]}`] : []));
  if (failed.length) throw Error(`${failed.length} of ${cases.length} failed:\n${failed.join('\n')}`);
  console.log(`ok: ${id} shows the loaded image and its toolbar in all ${cases.length} cases`);
} finally {
  await browser.close();
}
