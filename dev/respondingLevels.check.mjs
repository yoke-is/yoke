// VOICE_SHOTS=DIR python3 scripts/check-ui.py --timeout 120 -- node dev/respondingLevels.check.mjs
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright-core';
const out = process.env.VOICE_SHOTS;
assert(out); await mkdir(out, { recursive: true });
for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
    await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor();
    await page.evaluate(async () => {
      const { createVoiceComposer } = await import('/src/voice/composer.ts');
      const { readStatus, shared } = await import('/src/components/listenButton.ts');
      const { chatShown, readNewReply } = await import('/src/components/readAloudSwitch.ts');
      const { onSpeechOutput } = await import('/src/speech/playback.ts');
      const { emit: emitNative } = await import('/node_modules/@tauri-apps/api/event.js');
      await readStatus(); let emit;
      const calls = [];
      const vc = createVoiceComposer({
        prefs: { get: k => k === 'yoke.voice.mode' ? 'speak' : null, set() {} },
        backend: { status: async () => ({ available: true, mic: 'authorized', settings_link: false, model_ready: true, model_loaded: true, listening: false }), prepare: async () => {}, start: async () => { calls.push('start'); return 'Mock microphone'; }, stop: async () => { calls.push('stop'); emit({ type: 'final', text: '' }); return ''; }, openSettings: async () => {}, onEvent: async cb => { emit = cb; return () => {}; } },
        send: () => { throw Error('Reply playback must not send'); },
      });
      const column = Object.assign(document.createElement('div'), { className: 'col' }); column.append(vc.el);
      document.querySelector('.composer-wrap').replaceChildren(column);
      await vc.controller.init(); vc.controller.setBackground(false);
      const body = document.createElement('div'); body.textContent = 'Measured reply audio keeps its waveform while muted. '.repeat(30);
      chatShown('measured-reply', false); chatShown('measured-reply', true);
      readNewReply('measured-reply:new', Date.now() + 1000, 'measured-reply:new', () => body);
      // RMS from the fixed sentence in the silent native speech probe, before mute gain.
      const measured = [.001253, .015654, .098757, .138389, .165922, .202365, .232613, .227344, .226416, .245995];
      let sample = 0;
      const startLevels = () => setInterval(() => {
        const id = window.__tts.filter(x => x[0] === 'tts_speak').at(-1)?.[1]?.id;
        if (id) void emitNative('tts_level', { id, level: measured[sample++ % measured.length] });
      }, 20);
      onSpeechOutput(state => { window.measuredOutput = state; });
      window.measuredFixture = { player: shared(), calls, startLevels };
    });
    await page.waitForFunction(() => document.querySelector('.vc-state')?.textContent === 'Responding');
    assert(await page.locator('.vc-level').isHidden(), 'A voice without measured samples has no waveform');
    await page.evaluate(() => { window.measuredFixture.timer = window.measuredFixture.startLevels(); });
    await page.waitForFunction(() => document.querySelector('.vc-state')?.textContent === 'Responding' && window.measuredOutput.levels.includes(.232613));
    assert(await page.locator('.vc-level i.on').count() > 1);
    await page.screenshot({ path: join(out, `measured-responding-${name}.png`) });
    await page.getByRole('button', { name: 'Mute reply audio', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('.vc-state')?.textContent === 'Muted' && window.measuredOutput.levels.includes(.232613));
    await page.screenshot({ path: join(out, `measured-muted-${name}.png`) });
    assert.equal(await page.evaluate(() => window.__tts.filter(x => x[0] === 'tts_charge').length), 1);
    await page.evaluate(() => { clearInterval(window.measuredFixture.timer); window.measuredFixture.player.stop(); });
    await page.waitForFunction(() => window.measuredFixture.calls.filter(x => x === 'start').length === 2);
    console.log(`${name}: measured levels, mute retention, one charge and capture resumption PASS`);
  } finally { await browser.close(); }
}
