// VOICE_SHOTS=DIR python3 scripts/check-ui.py --timeout 180 -- node dev/naturalLevels.check.mjs
// A natural-voice reply's waveform comes from its own MP3, decoded in Chromium and WebKit.
// Needs ffmpeg to encode the test clip.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright-core';

const out = process.env.VOICE_SHOTS;
assert(out); await mkdir(out, { recursive: true });
// 0.6 s of a 0.5-amplitude tone (RMS about 0.35), then 0.6 s of silence.
const mp3 = execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
  'aevalsrc=0.5*sin(2*PI*440*t)*lt(t\\,0.6):s=24000:d=1.2', '-ac', '1', '-b:a', '48k', '-f', 'mp3', 'pipe:1']);
const clip = mp3.toString('base64');

for (const [name, engine, args] of [['chromium', chromium, ['--autoplay-policy=no-user-gesture-required']], ['webkit', webkit, []]]) {
  const browser = await engine.launch({ headless: true, args });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
    await page.addInitScript((mp3_b64) => {
      localStorage.setItem('yoke-mock-natural-voice', 'on');
      // WebKit only lets muted audio start without a gesture.
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function () { this.muted = true; return play.call(this); };
      window.__naturalSpeech = () => ({ status: 'audio', clips: [{ mp3_b64, words: [] }] });
    }, clip);
    await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor();

    const measured = await page.evaluate(async (mp3_b64) => {
      const { decodeClipLevels } = await import('/src/speech/clipLevels.ts');
      const levels = await decodeClipLevels(Uint8Array.from(atob(mp3_b64), (c) => c.charCodeAt(0)));
      return levels && Array.from(levels);
    }, clip);
    assert(measured, `${name} decoded the MP3`);
    const tone = measured.slice(5, 25), silence = measured.slice(-20);
    assert(tone.every((v) => v > 0.3 && v < 0.4), `${name} tone RMS: ${tone}`);
    assert(silence.every((v) => v < 0.01), `${name} silence RMS: ${silence}`);

    await page.evaluate(async () => {
      const { createVoiceComposer } = await import('/src/voice/composer.ts');
      const { readStatus } = await import('/src/components/listenButton.ts');
      const { chatShown, readNewReply } = await import('/src/components/readAloudSwitch.ts');
      const { onSpeechOutput } = await import('/src/speech/playback.ts');
      await readStatus();
      let emit;
      const vc = createVoiceComposer({
        prefs: { get: k => k === 'yoke.voice.mode' ? 'speak' : null, set() {} },
        backend: { status: async () => ({ available: true, mic: 'authorized', settings_link: false, model_ready: true, model_loaded: true, listening: false }), prepare: async () => {}, start: async () => 'Mock microphone', stop: async () => { emit({ type: 'final', text: '' }); return ''; }, openSettings: async () => {}, onEvent: async cb => { emit = cb; return () => {}; } },
        send: () => { throw Error('Reply playback must not send'); },
      });
      const column = Object.assign(document.createElement('div'), { className: 'col' }); column.append(vc.el);
      document.querySelector('.composer-wrap').replaceChildren(column);
      await vc.controller.init(); vc.controller.setBackground(false);
      const body = document.createElement('div'); body.textContent = 'A natural reply with a measured waveform.';
      chatShown('natural-reply', false); chatShown('natural-reply', true);
      window.naturalLevels = [];
      onSpeechOutput(state => { if (state.active) window.naturalLevels = state.levels; });
      readNewReply('natural-reply:new', Date.now() + 1000, 'natural-reply:new', () => body);
    });
    await page.waitForFunction(() => document.querySelector('.vc-state')?.textContent === 'Responding' && window.naturalLevels.some(v => v > 0.3));
    assert(await page.locator('.vc-level i.on').count() > 1, `${name} shows the waveform`);
    await page.screenshot({ path: join(out, `natural-responding-${name}.png`) });
    assert.equal(await page.evaluate(() => window.__tts.filter(x => x[0] === 'tts_natural').length), 1);
    assert.equal(await page.evaluate(() => window.__tts.filter(x => x[0] === 'tts_speak').length), 0);
    console.log(`${name}: decoded MP3 levels (tone ${tone[0].toFixed(3)}, silence ${silence[0].toFixed(4)}), waveform, one synthesis request PASS`);
  } finally { await browser.close(); }
}
