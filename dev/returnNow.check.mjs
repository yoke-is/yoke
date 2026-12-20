// python3 scripts/check-ui.py --base <base> -- node dev/returnNow.check.mjs
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
const out = process.env.VOICE_SHOTS ?? mkdtempSync(join(tmpdir(), 'voice-return-'));
const tag = process.env.SHOT_TAG ?? 'after';
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  for (const width of [760, 1000, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor();
    await page.evaluate(async () => {
      const frozen = Date.now(); Date.now = () => frozen;
      const { createVoiceComposer } = await import('/src/voice/composer.ts');
      let emit;
      const sent = [];
      const vc = createVoiceComposer({
        prefs: { get: key => key === 'yoke.voice.mode' ? 'speak' : null, set() {} },
        backend: { status: async () => ({ available: true, mic: 'authorized', settings_link: false, model_ready: true, model_loaded: true, listening: false }), prepare: async () => {}, start: async () => 'Mock microphone', stop: async () => '', openSettings: async () => {}, onEvent: async callback => { emit = callback; return () => {}; } },
        send: text => { sent.push(text); },
      });
      const column = Object.assign(document.createElement('div'), { className: 'col' });
      column.append(vc.el);
      document.querySelector('.composer-wrap').replaceChildren(column);
      await vc.controller.init(); vc.controller.setBackground(false);
      emit({ type: 'partial', text: 'Ship the release.' }); emit({ type: 'speech-end' });
      vc.el.querySelector('[data-mode="speak"]').focus();
      window.voiceReturnFixture = { vc, sent };
    });
    await page.locator('.vc-listen[data-tone="counting"]').waitFor();
    await page.screenshot({ path: join(out, `return-${tag}-${width}.png`) });
    if (tag !== 'before') {
      assert.match(await page.locator('.vc-state').innerText(), /Sending in \d+s/);
      assert.equal(await page.locator('.vc-hint kbd').innerText(), '↩');
      const hint = await page.locator('.vc-hint').boundingBox();
      const composer = await page.locator('.vc').boundingBox();
      assert(hint && composer && hint.x >= composer.x && hint.x + hint.width <= composer.x + composer.width, 'Hint stays inside the composer');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => window.voiceReturnFixture.sent.length === 1);
      assert.deepEqual(await page.evaluate(() => window.voiceReturnFixture.sent), ['Ship the release.']);
    }
    console.log({ tag, width, screenshot: `return-${tag}-${width}.png` });
    await page.close();
  }
} finally { await browser.close(); }
