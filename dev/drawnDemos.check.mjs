// Headless check, in WebKit as Yoke's window is, that everything What's new's drawn demos show fits
// their pictures, through the whole of each one's animation.
//   python3 scripts/check-ui.py -- node dev/drawnDemos.check.mjs [OUT_DIR]
import { webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { join } from 'node:path';

const out = process.argv[2];
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await webkit.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 700, height: 420 }, deviceScaleFactor: 2 });
  page.on('pageerror', (e) => { throw e; });
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const ids = await page.evaluate(async () => (await import('/src/components/whatsNewDemos.ts')).DEMO_IDS);
  assert.ok(ids.includes('agent-row'));
  const cut = [];
  for (const id of ids) {
    await page.evaluate(async (name) => {
      const { demo } = await import('/src/components/whatsNewDemos.ts');
      const stage = document.createElement('div');
      stage.className = 'demo-stage';
      stage.style.width = '640px';
      stage.append(demo(name));
      document.body.replaceChildren(stage);
    }, id);
    if (out) {
      await page.locator('.demo-stage').screenshot({ path: join(out, `drawn-${id}${tag}.png`) });
      // Late in the animation too: a click's result shows only then.
      await page.evaluate(() => document.querySelector('.demo-scene').style.setProperty('--still', '-4s'));
      await page.locator('.demo-stage').screenshot({ path: join(out, `drawn-${id}-4s${tag}.png`) });
    }
    // The longest animation is 7 s; --still holds a scene at one moment of it.
    cut.push(...await page.evaluate((name) => {
      const scene = document.querySelector('.demo-scene');
      const found = new Map();
      for (let t = 0; t < 7; t += 0.25) {
        scene.style.setProperty('--still', `-${t}s`);
        for (const el of scene.querySelectorAll('*')) {
          if (el.closest('.demo-pointer') || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
          const r = el.getBoundingClientRect();
          // The bar clips its own words while it opens and closes.
          const bar = el.parentElement.closest('.stop-bar');
          if (!r.width || !r.height || (bar && bar.scrollHeight > bar.clientHeight + 1)) continue;
          for (const frame of [scene, el.parentElement.closest('.demo-window, .drawer')]) {
            if (!frame) continue;
            const f = frame.getBoundingClientRect();
            const over = Math.max(f.left - r.left, f.top - r.top, r.right - f.right, r.bottom - f.bottom) / 2;
            const key = `${name}: .${el.getAttribute('class') ?? el.tagName} in .${frame.className}`;
            if (over > 0.5 && over > (found.get(key)?.over ?? 0)) found.set(key, { over, t });
          }
        }
      }
      return [...found].map(([key, { over, t }]) => `${key} is cut off by ${over.toFixed(1)}px at ${t}s`);
    }, id));
  }
  assert.deepEqual(cut, []);
  console.log(`Every drawn demo fits its picture: ${ids.join(', ')}`);
} finally {
  await browser.close();
}
