// The image viewer goes between a message's pictures: arrows at the window's sides, the Left and
// Right keys, "2 of 4", and Escape still closes. In Chromium and in WebKit, wide and narrow.
//   python3 scripts/check-ui.py --base origin/main -- node dev/viewerSteps.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
mkdirSync(out, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';
const words = 'Four screens from the walkthrough';

async function check(name, engine) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    page.setDefaultTimeout(10_000);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&update=none&mode=guest`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const box = page.getByRole('textbox', { name: 'Message', exact: true });
    await box.waitFor();
    await box.evaluate((el) => {
      const dt = new DataTransfer();
      [[900, 500], [500, 900], [300, 200], [1600, 700]].forEach(([w, h], n) => {
        const c = Object.assign(document.createElement('canvas'), { width: w, height: h });
        const g = c.getContext('2d');
        g.fillStyle = `hsl(${n * 80} 45% 88%)`; g.fillRect(0, 0, w, h);
        g.fillStyle = '#15140f'; g.font = '48px system-ui'; g.fillText(`Screen ${n + 1}`, 40, 100);
        dt.items.add(new File([Uint8Array.from(atob(c.toDataURL('image/png').split(',')[1]), (x) => x.charCodeAt(0))], `Screen ${n + 1}.png`, { type: 'image/png' }));
      });
      const paste = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(paste, 'clipboardData', { value: dt });
      el.dispatchEvent(paste);
    });
    await page.waitForFunction(() => document.querySelectorAll('.composer-wrap img').length === 4);
    await box.fill(words);
    await box.press('Enter');
    const message = page.locator('.thread .msg:not(.pending)', { hasText: words });
    await message.getByRole('button', { name: 'Enlarge Screen 2.png' }).click();
    const viewer = page.locator('.image-dialog');
    await viewer.waitFor();
    await page.screenshot({ path: `${out}/viewer-steps-${name}-${tag}.png` });
    const previous = viewer.getByRole('button', { name: 'Previous' });
    const next = viewer.getByRole('button', { name: 'Next' });
    const at = async (n) => {
      assert.equal(await viewer.count(), 1, `${name}: one viewer`);
      assert.equal(await viewer.getAttribute('aria-label'), `Screen ${n}.png`, name);
      assert.equal(await viewer.locator('.viewer-count').textContent({ timeout: 1000 }).catch(() => null), `${n} of 4`, `${name}: its place among the pictures`);
      assert.deepEqual([await previous.isVisible(), await next.isVisible()], [n > 1, n < 4], `${name}: arrows at ${n}`);
    };
    await at(2);
    const place = await next.boundingBox();
    await next.click();
    await at(3);
    assert.deepEqual(await next.boundingBox(), place, `${name}: the arrow holds still between pictures of other sizes`);
    await next.click();
    await at(4);
    await page.keyboard.press('ArrowRight');
    await at(4);
    for (const n of [3, 2, 1]) { await page.keyboard.press('ArrowLeft'); await at(n); }
    // Narrow: the arrows stay in the window and can be pressed over the picture.
    await page.setViewportSize({ width: 480, height: 700 });
    await next.click();
    await next.click();
    await next.click();
    await at(4);
    await page.screenshot({ path: `${out}/viewer-steps-narrow-${name}-${tag}.png` });
    const r = await previous.boundingBox();
    assert.ok(r.x >= 0 && r.width === 40 && r.height === 40, `${name}: ${JSON.stringify(r)}`);
    // A redraw behind the viewer leaves it and its place alone.
    await page.evaluate(async () => (await import('/src/app.ts')).render());
    await page.keyboard.press('ArrowLeft');
    await at(3);
    await page.keyboard.press('Escape');
    await page.locator('.image-scrim').waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Enlarge Screen 3.png', `${name}: focus goes to the picture last shown`);
    console.log(`${name}: arrows and keys go through all four pictures, and Escape closes`);
  } finally {
    await browser.close();
  }
}

const results = await Promise.allSettled([check('chromium', chromium), check('webkit', webkit)]);
for (const r of results) if (r.status === 'rejected') console.error(r.reason);
if (results.some((r) => r.status === 'rejected')) process.exit(1);
