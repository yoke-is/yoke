// Headless check of the screen video's camera bubble in the app's own page, with Chromium's fake
// camera: round, bottom-left of the area, the camera playing, at two sizes, and its controls
// hidden until hovered (they would be recorded otherwise).
//   python3 scripts/check-ui.py -- node dev/cameraBubble.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({
  headless: true,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
});
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  await context.grantPermissions(['camera']);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(process.env.YOKE_MOCK_URL);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });

  // A stand-in for the dragged area: the middle of the window, outlined so the shots show it.
  await page.evaluate(async () => {
    localStorage.removeItem('yoke.cameraBubble');
    const area = document.createElement('div');
    area.id = 'check-area';
    Object.assign(area.style, { position: 'fixed', left: '240px', top: '120px', width: '800px', height: '520px', outline: '2px dashed #f0a400', zIndex: 29, pointerEvents: 'none' });
    document.body.append(area);
    const { showCameraBubble } = await import('/src/components/cameraBubble.ts');
    const host = document.createElement('div');
    Object.assign(host.style, { position: 'fixed', inset: '0', zIndex: 30, pointerEvents: 'none' });
    document.body.append(host);
    const b = showCameraBubble(host, { left: 240, top: 120, width: 800, height: 520 });
    if (!b) throw new Error('no bubble: turned off or stopped');
    b.el.style.pointerEvents = 'auto';
  });
  const bubble = page.locator('.camera-bubble');
  await page.waitForFunction(() => (document.querySelector('.camera-bubble-video')?.videoWidth ?? 0) > 0);
  await page.mouse.move(5, 5);

  const shape = () => bubble.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { left: r.left, bottom: r.bottom, size: r.width, round: getComputedStyle(el).borderRadius, controls: getComputedStyle(el.querySelector('.camera-bubble-off')).opacity };
  });
  const area = { x: 200, y: 80, width: 880, height: 600 };
  let s = await shape();
  assert.deepEqual(s, { left: 256, bottom: 624, size: 160, round: '50%', controls: '0' }, 'bottom-left, 16 px in, 160 px, controls hidden');
  await page.screenshot({ path: `${out}/1-bubble-160.png`, clip: area });

  await bubble.hover();
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.camera-bubble-off')).opacity === '1');
  await page.screenshot({ path: `${out}/2-bubble-hovered.png`, clip: area });

  const handle = page.locator('button.camera-bubble-resize');
  await handle.focus();
  for (let i = 0; i < 8; i++) await page.keyboard.press('ArrowUp');
  await page.mouse.move(5, 5);
  await handle.blur();
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.camera-bubble-off')).opacity === '0');
  s = await shape();
  assert.deepEqual(s, { left: 256, bottom: 624, size: 288, round: '50%', controls: '0' }, 'grew to 288 px, same corner');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('yoke.cameraBubble')).size), 288, 'size remembered');
  await page.screenshot({ path: `${out}/3-bubble-288.png`, clip: area });

  await page.locator('button.camera-bubble-off').evaluate((b) => b.click());
  assert.equal(await bubble.count(), 0, 'Off removes the bubble');
  assert.deepEqual(errors, []);
  console.log('PASS camera bubble: 160 px and 288 px, bottom-left, camera playing, controls only on hover, Off removes it');
} finally {
  await browser.close();
}
