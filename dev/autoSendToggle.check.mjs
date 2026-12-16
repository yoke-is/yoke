// python3 scripts/check-ui.py --base <base> -- node dev/autoSendToggle.check.mjs
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
const out = process.env.VOICE_SHOTS ?? mkdtempSync(join(tmpdir(), 'autosend-toggle-'));
const tag = process.env.SHOT_TAG ?? 'after';
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  await page.addInitScript(() => { localStorage.setItem('yoke.voice.mode', 'speak'); localStorage.setItem('yoke.voice.autoSend', 'true'); });
  await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&silent=1&update=none&voice=1`);
  await page.locator('html[data-mock-ready]').waitFor();
  const toggle = page.getByRole('switch', { name: 'Auto-send' });
  await toggle.waitFor();
  const style = () => toggle.evaluate(el => {
    const track = el.querySelector('.vc-sw');
    const thumb = getComputedStyle(track, '::after');
    return { on: el.getAttribute('aria-checked'), background: getComputedStyle(track).backgroundColor, edge: getComputedStyle(track).boxShadow, fill: getComputedStyle(el.closest('.vc-box')).backgroundColor, radius: thumb.borderRadius, width: thumb.width, height: thumb.height };
  });
  const on = await style();
  await page.locator('.composer-wrap').screenshot({ path: join(out, `toggle-${tag}-on.png`) });
  await toggle.click();
  await page.waitForTimeout(150);
  const off = await style();
  await page.locator('.composer-wrap').screenshot({ path: join(out, `toggle-${tag}-off.png`) });
  assert.equal(on.on, 'true'); assert.equal(off.on, 'false');
  assert.notEqual(on.background, off.background);
  const contrast = (edge, fill) => {
    const luminance = color => {
      const rgb = color.match(/rgba?\(([^)]+)/)?.[1].split(',').slice(0, 3).map(Number);
      assert(rgb?.length === 3 && rgb.every(Number.isFinite), 'Contrast needs a parsed edge colour');
      return rgb.map(n => { const c = n / 255; return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4; }).reduce((n, c, i) => n + c * [.2126, .7152, .0722][i], 0);
    };
    const a = luminance(edge), b = luminance(fill); return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
  };
  if (tag !== 'before') {
    assert.throws(() => contrast('none', on.fill), 'A missing edge is not black');
    assert(contrast(on.edge, on.fill) >= 3, 'On-state edge has visible control contrast');
    assert(contrast(off.edge, off.fill) >= 3, 'Off-state edge has visible control contrast');
    assert.equal(on.background, 'rgb(255, 255, 255)');
    assert.equal(on.width, on.height);
    assert.equal(on.radius, '2px'); assert.equal(off.radius, '2px');
  }
  console.log({ tag, on, off });
} finally { await browser.close(); }
