// python3 scripts/check-ui.py --base <base> -- node dev/echoPause.check.mjs
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
const out = process.env.VOICE_SHOTS ?? mkdtempSync(join(tmpdir(), 'voice-echo-'));
const tag = process.env.SHOT_TAG ?? 'after';
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.evaluate(async () => {
    const { createVoiceComposer } = await import('/src/voice/composer.ts');
    const { shared, readStatus } = await import('/src/components/listenButton.ts');
    await readStatus();
    let emit;
    const calls = [];
    const vc = createVoiceComposer({
      prefs: { get: key => key === 'yoke.voice.mode' ? 'speak' : null, set() {} },
      backend: { status: async () => ({ available: true, mic: 'authorized', settings_link: false, model_ready: true, model_loaded: true, listening: false }), prepare: async () => {}, start: async () => { calls.push('start'); return 'Mock microphone'; }, stop: async () => { calls.push('stop'); emit({ type: 'final', text: '' }); return ''; }, openSettings: async () => {}, onEvent: async callback => { emit = callback; return () => {}; } },
      send: () => { throw Error('Playback must not send'); },
    });
    const column = Object.assign(document.createElement('div'), { className: 'col' }); column.append(vc.el);
    document.querySelector('.composer-wrap').replaceChildren(column);
    await vc.controller.init(); vc.controller.setBackground(false);
    const draft = vc.el.querySelector('.vc-text'); draft.value = 'Keep my draft.'; draft.dispatchEvent(new Event('input', { bubbles: true }));
    const body = document.createElement('div'); body.textContent = 'This is Yoke reading a reply aloud. '.repeat(20);
    await shared().play('echo-check', body);
    emit({ type: 'partial', text: "Yoke's own voice", voice: { matched: false, score: .1 } });
    window.echoFixture = { vc, calls, player: shared() };
  });
  await page.screenshot({ path: join(out, `echo-${tag}.png`) });
  if (tag !== 'before') {
    assert.equal(await page.locator('.vc-held').isVisible(), false);
    assert.equal(await page.locator('[data-mode="speak"]').getAttribute('data-mic'), '');
    assert.equal(await page.locator('.vc-text').evaluate((el) => el.value), 'Keep my draft.');
    assert(await page.evaluate(() => window.echoFixture.calls.includes('stop')));
    await page.evaluate(() => window.echoFixture.player.stop());
    await page.waitForFunction(() => window.echoFixture.calls.filter(x => x === 'start').length === 2);
    assert.equal(await page.locator('.vc-state').innerText(), 'Listening');
  }
  console.log({ tag, pausedCapture: tag !== 'before', screenshot: `echo-${tag}.png` });
} finally { await browser.close(); }
