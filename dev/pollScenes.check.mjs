// A release scene that changes what the app shows makes the app read it again, rather than waiting
// for the app's own next read: some come only every 10 s or more, about as long as a scene's wait,
// so the scene passes or fails by when its page loaded. Here those timers never fire (the mock's own
// of 10 s and more with them), so a scene that needs one fails every time. Shorter timers still run.
// Prints each scene's time.
// Run: python3 scripts/check-ui.py --timeout 900 -- node dev/pollScenes.check.mjs [ID...]
import { chromium } from 'playwright-core';
import { readFile } from 'node:fs/promises';
import { SCENES } from '../scripts/screenshots/release-scenes.mjs';
import { openMock } from '../scripts/screenshots/release-features.mjs';
import { runScene } from '../scripts/screenshots/scene-repeat.mjs';
if (!process.env.YOKE_MOCK_URL) throw Error('Set YOKE_MOCK_URL');
const url = new URL(process.env.YOKE_MOCK_URL);
const csp = JSON.parse(await readFile(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8')).app.security.csp;
const ids = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(SCENES);
const failed = [];
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}) });
// openMock makes each scene's context; every page in it starts with the slow timers held.
const holding = {
  newContext: async (options) => {
    const context = await browser.newContext(options);
    await context.addInitScript(() => {
      for (const name of ['setInterval', 'setTimeout']) {
        const real = window[name].bind(window);
        // Put off for weeks rather than dropped, so the app still gets a timer's id.
        window[name] = (run, ms, ...rest) => real(run, ms >= 10_000 ? 2 ** 31 - 1 : ms, ...rest);
      }
    });
    return context;
  },
};
try {
  for (const id of ids) {
    const start = Date.now();
    let error = null;
    try {
      await runScene(id, SCENES[id], (query) => openMock(holding, url, csp, query));
    } catch (e) {
      failed.push(error = e.message.split('\n')[0]);
    }
    console.log(`${((Date.now() - start) / 1000).toFixed(1).padStart(5)} s  ${id}${error ? '  FAILED' : ''}`);
  }
} finally {
  await browser.close();
}
if (failed.length) throw Error(`${failed.length} of ${ids.length} scenes failed with the app's slow timers held:\n${failed.join('\n')}`);
console.log(`ok: ${ids.length} scenes, with the app's slow timers held`);
